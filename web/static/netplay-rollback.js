/**
 * kaillera-next — Rollback Netplay Engine
 *
 * Deterministic netplay for up to 4 players running EmulatorJS
 * (mupen64plus-next WASM core) in sync. All players run their own
 * emulator instance and exchange inputs each frame.
 *
 * The product-facing engine is Rollback: GGPO-style input prediction
 * with C-level replay (build/.../kn_rollback.c), exposed as the
 * "rollback" wire-protocol mode and as window.NetplayRollback.
 *
 * Every frame runs on the C engine (specs/engine_start.qnt). Lockstep
 * mode is the same engine with nothing predicted: a frame runs only once
 * every player's input for it is here. A core without the C engine's
 * exports stops at the start and says so.
 *
 * The names "lockstep" / "lockstep-ready" / "_lockstepActive" /
 * "[lockstep]" log prefix appear throughout this file as implementation
 * vocabulary (the start handshake, lockstep mode) and as stable
 * protocol/log labels. They are deliberately NOT renamed.
 *
 * ── Network Topology ──────────────────────────────────────────────────────
 *
 *   Players form a full mesh: up to 6 bidirectional WebRTC DataChannel
 *   connections for 4 players (N*(N-1)/2). Each player sends their input
 *   to every other player each frame. Spectators receive a canvas video
 *   stream from the host (slot 0) but do not participate in lockstep.
 *
 *   Connection initiation rules:
 *     - Normal join: lower slot number creates the DataChannel and sends
 *       the WebRTC offer. Higher slot waits for incoming offer.
 *     - Late join: the joining player always initiates (avoids race where
 *       host's offer arrives before the joiner has registered listeners).
 *     - Spectators: never initiate — players create connections TO them.
 *
 *   The host (slot 0) is the roster authority — it broadcasts which player
 *   slots are active over DataChannels. All peers apply the same roster to
 *   ensure identical input application on every frame.
 *
 * ── Startup Sequence ──────────────────────────────────────────────────────
 *
 *   1. All players boot EmulatorJS independently and wait for the WASM
 *      core to be ready (MIN_BOOT_FRAMES = 120 frames for all players).
 *   2. Standard online cheats applied automatically via KNShared for
 *      vanilla SSB64 only (gated by ROM hash — Smash Remix and other
 *      mods are excluded to avoid RDRAM corruption from mismatched
 *      memory layouts).
 *   3. INPUT_BASE auto-discovery: calls _simulate_input(0, 0, 1) and scans
 *      the first 4MB of HEAPU8 for the changed byte. This locates the core's
 *      internal input_state array, which varies per WASM compilation.
 *   4. Host captures a save state, gzip-compresses it, base64-encodes it,
 *      and sends it to all guests via Socket.IO (save states are ~1.5MB,
 *      too large for WebRTC DataChannels which have SCTP buffering limits).
 *      State may be fetched from server cache (by ROM hash) to skip host
 *      boot entirely.
 *   5. RTT measurement: 3 ping-pong rounds over each DataChannel. The
 *      median RTT determines initial auto frame delay: ceil(median_ms / 16.67),
 *      clamped to [2, 9]. Both sides exchange their delay preference and
 *      the maximum becomes the effective DELAY_FRAMES. Delay is fixed for
 *      the entire session — no dynamic adjustment during play.
 *   6. All players load the same save state (double-load: first restores
 *      CPU+RAM, then enterManualMode() captures rAF, second load fixes
 *      any free-frame drift between the loads). Frame counter resets to 0.
 *   7. Lockstep tick loop starts via setInterval(16).
 *
 * ── Frame Stepping (Manual Mode) ─────────────────────────────────────────
 *
 *   The patched core passes scheduled runners to this module. Older cores
 *   use the name-filtered rAF interceptor. stepOneFrame takes one runner
 *   and checks dispatch and cycle progress before counting the step.
 *
 *   The tick loop uses setInterval(16) instead of rAF because rAF is
 *   throttled to ~1fps in background tabs, which would stall the game.
 *
 * ── Tick Loop (Per-Frame) ─────────────────────────────────────────────────
 *
 *   Each tick at frame N (lockstep mode waits at step 4 for every
 *   player's input for the frame instead of predicting it; a player
 *   missing for 5 s is dropped):
 *     1. Apply pending resync state if buffered
 *     2. Proportional frame pacing check — skip ticks if ahead of slowest peer
 *     3. Read local input → 24-bit mask, send to all peers
 *     4. Drain _pendingCInputs queue: WebRTC callbacks push remote inputs
 *        to a JS array; they are fed to the C engine (kn_feed_input) here
 *        at the tick boundary, guaranteeing a consistent input snapshot.
 *     5. kn_pre_tick(): C engine saves state to ring buffer, stores local
 *        input, predicts missing remote input (last-known). If a pending
 *        misprediction was detected by the drain above, restores state and
 *        replays through the same JS stepOneFrame path, optionally using a
 *        bounded mini-burst so catch-up can finish faster when budget allows.
 *        Returns 2 if catching up (JS steps emulator), 0 for normal.
 *     6. Read inputs from C ring buffer via kn_get_input(), write to WASM
 *        via writeInputToMemory
 *     7. Step one frame via EJS runner, feed audio
 *     8. kn_post_tick(): advance C frame counter
 *     9. After replay catch-up completes, hash RDRAM and broadcast to
 *        peer for determinism verification (rb-check).
 *
 * ── Frame Pacing (Proportional Throttle) ────────────────────────────────
 *
 *   Prevents the faster machine from outrunning the slower one's input
 *   stream. Tracks frame advantage (local frame - min remote frame) as
 *   an exponential moving average with asymmetric alpha:
 *     - Rising (falling behind): α = 0.1 (slow to trigger, avoids jitter)
 *     - Falling (catching up):   α = 0.2 (fast to release throttle)
 *   Proportional skip based on excess = rawAdvantage - DELAY_FRAMES:
 *     excess 1 → 25% skip, excess 2 → 50%, excess 3 → 75%, excess ≥4 → 100%
 *   Disabled during 120-frame warmup while connections stabilize.
 *
 * ── Input Encoding ────────────────────────────────────────────────────────
 *
 *   24-bit mask packed into an Int32:
 *     Bits  0-15: digital buttons (A, B, Start, D-pad, L, R, Z, etc.)
 *     Bits 16-17: left stick X (bit 16 = right, bit 17 = left)
 *     Bits 18-19: left stick Y (bit 18 = down, bit 19 = up)
 *     Bits 20-21: C-stick X (right/left)
 *     Bits 22-23: C-stick Y (down/up)
 *   Analog axes are reconstructed as ±32767 from the bit pairs.
 *
 * ── Audio ─────────────────────────────────────────────────────────────────
 *
 *   OpenAL (Emscripten's default audio) is killed at lockstep start:
 *   all AL sources stopped, AudioContext suspended, resume() overridden
 *   to prevent browser auto-resume on user gestures. Instead, audio is
 *   captured per-frame from WASM memory via custom core exports
 *   (_kn_get_audio_ptr, _kn_get_audio_samples, _kn_reset_audio,
 *   _kn_get_audio_rate) and fed to an AudioWorklet ring buffer (~500ms,
 *   large enough to bridge resync stalls) in audio-worklet-processor.js.
 *   Falls back to ScriptProcessorNode when AudioWorklet is unavailable
 *   (AudioBufferSourceNode doesn't produce sound on iOS WKWebView).
 *   The patched WASM core bypasses AUDIO_FLAG_SUSPENDED in deterministic
 *   mode so audio capture always runs regardless of RetroArch's internal
 *   suspend/resume state. This ensures audio is frame-locked to the
 *   lockstep tick and identical across all players.
 *   Host also routes audio to a MediaStreamDestination for spectators.
 *
 * ── Deterministic Timing ──────────────────────────────────────────────────
 *
 *   With the patched (forked) WASM core, _kn_set_deterministic(1) is
 *   called at lockstep start. This makes _emscripten_get_now() return a
 *   monotonically increasing value based on frame count (set each frame
 *   via _kn_set_frame_time). The stock (CDN) core falls back to a JS-
 *   level performance.now() shim via window._kn_frameTime.
 *
 * ── RNG State Handling (Smash Remix) ────────────────────────────────────
 *
 *   Live lockstep does not force-write Remix RNG fields every frame. Those
 *   addresses have proven version-sensitive, and the authoritative startup
 *   title capture keeps menu/CSS random selection in one shared state. On late
 *   join, the host still transfers current RNG state in the late-join-state
 *   message.
 *
 * ── Dual DataChannels (Input + Sync-State) ──────────────────────────────
 *
 *   Each peer connection has two DataChannels: 'lockstep' (default
 *   priority) for 16-byte input messages and 'sync-state' (very-low
 *   priority) for state transfer. This prevents 1MB+ state bursts from
 *   blocking the SCTP stream and causing 200-450ms input stalls.
 *
 * ── Desync Detection & Resync (Star Topology) ────────────────────────────
 *
 *   Enabled by default (resyncEnabled flag). Star topology: host (slot 0) is the
 *   sync authority. Two hashing paths:
 *
 *   1. C-level (patched core): _kn_sync_hash() hashes game-specific
 *      RDRAM regions directly in C — fast and deterministic.
 *      Uses full _kn_sync_read/write for state transfer.
 *   2. JS fallback: FNV-1a hash of RDRAM via direct HEAPU8 access,
 *      falling back to getState() serialization.
 *
 *   Periodic hash broadcasts are disabled — AI DMA determinism +
 *   SoftFloat FPU makes steady-state gameplay deterministic. Resync is
 *   triggered by reconnect, mobile lifecycle, network-change, input-stall,
 *   boot-correction, peer-recovery, and explicit sync-request paths.
 *   When triggered, the host responds with compressed
 *   state in 64KB DataChannel chunks. State is buffered for async
 *   application at the next clean frame boundary — no mid-frame stall.
 *   Resync attempts use exponential backoff (400ms→8s) to avoid cascades.
 *   State is XOR-delta compressed against the last applied state; proactive
 *   pushes are always full (independent of the delta chain) so packet loss
 *   is harmless.
 *
 * ── Peer Phantom Detection ──────────────────────────────────────────────
 *
 *   Tracks wall-clock time of each peer's last frame advancement. If a
 *   peer hasn't sent a new frame for 5 seconds (PEER_DEAD_MS), it's
 *   marked as phantom and excluded from pacing calculations. On recovery
 *   (frame arrives), phantom state clears and a resync is triggered.
 *
 *   Pacing state (phantom flags, advance timestamps) is reset at all
 *   late-join resume paths — the host's late-join-ready handler, the
 *   non-host peers' late-join-resume DC handler, and the safety timeout.
 *   Without this reset, the 5-15s pause triggers phantom detection.
 *
 * ── Mesh Health Check (~5s) ──────────────────────────────────────────────
 *
 *   Every 300 frames, the host reconciles _knownPlayers (server truth
 *   from users-updated events) against actual DataChannel state. Re-
 *   initiates WebRTC connections to players the server says are active
 *   but who don't have healthy DCs.
 *
 * ── Coordinated Sync Scheduling ──────────────────────────────────────────
 *
 *   When multiple guests request sync at the same frame, the host
 *   schedules a single state capture at currentFrame + 15 (to absorb
 *   RTT) and broadcasts to all requesting guests simultaneously.
 *
 * ── Audio Fade on Resync ─────────────────────────────────────────────────
 *
 *   Before applying a resync state, audio fades out over 30ms via
 *   GainNode. After state load, fades back in over 50ms. Prevents
 *   audio pops/clicks during state snaps.
 *
 * ── Late Join ─────────────────────────────────────────────────────────────
 *
 *   Pull model — the joiner requests state when ready:
 *     1. Joiner boots emulator minimally, enters manual mode
 *     2. Sends "request-late-join" via Socket.IO data-message
 *     3. Host captures + compresses state, pauses all players' tick loops
 *        (late-join-pause via DC), sends "late-join-state" with the current
 *        frame number, effective delay, and rollback transport mode
 *     4. Joiner loads state via kn_load_state_immediate, syncs C rollback
 *        engine frame counter (kn_set_frame), pre-fills delay gap with
 *        zero input, starts lockstep tick loop
 *     5. Joiner sends "late-join-ready" — host resumes all tick loops,
 *        resets pacing/phantom state (wall-clock time advances during
 *        the pause but tick loops are frozen — without reset, phantom
 *        detection would immediately exclude the joiner)
 *     6. Late joiners skip boot convergence (300-frame lockstep window)
 *        and enter rollback prediction mode immediately — they loaded
 *        the host's state directly, no boot race to protect against
 *   The late-joiner always initiates WebRTC connections to avoid the
 *   offer-before-listener race condition. Safety timeout (15s) resumes
 *   all players if the joiner fails to send late-join-ready.
 *
 * ── Drop Handling ─────────────────────────────────────────────────────────
 *
 *   When a peer's DataChannel closes or ICE connection fails:
 *     - Reconnect is attempted for up to 15 seconds (re-offer cycle)
 *     - If reconnect fails, their input in WASM memory is zeroed
 *       (neutral stick, no buttons)
 *     - They're removed from the peer map and input tracking
 *     - Remaining players continue — the tick loop handles zero active
 *       peers gracefully (single-player mode)
 *     - The dropped player can re-join as late join
 *
 * ── Tab Visibility ──────────────────────────────────────────────────────
 *
 *   A visibilitychange listener detects when the tab loses or regains
 *   focus. Background tabs are naturally throttled by the browser
 *   (~1fps setInterval). Returning does nothing: the other players' input
 *   stall holds them near this page's last input.
 *
 * ── Diagnostics ─────────────────────────────────────────────────────────
 *
 *   _debugLog: timestamped log of [lockstep] and [play] console output
 *   _syncLogRing: 10,000-entry circular buffer for sync events (hash
 *     mismatches, resync triggers, frame caps), exportable as CSV
 *   window.KNDiag.eventLog: frame-level diagnostic events (cleared each tick,
 *     only active when window._KN_DIAG is set)
 *   debug-sync / debug-logs: Socket.IO events for remote log upload to server
 *   Sync hash/resync operations run in a Web Worker to avoid blocking
 *   the main thread during compression/decompression.
 */

(function () {
  'use strict';

  const _urlParams = new URLSearchParams(window.location.search);
  const _diagnosticOptions = window.KNDiag?.options ?? {};
  const _isLocalDev = _diagnosticOptions.local;
  const _delayShadow = _isLocalDev ? window.KNCore?.play?.createDelayShadow?.() : null;
  const _networkQualityShadow =
    _isLocalDev && _diagnosticOptions.tickProfile
      ? window.KNCore?.play?.createNetworkQualityShadow?.({
          source: () => _networkQualitySource(),
          profile: () => window.__knTickProfile || [],
        })
      : null;
  const _knPerfLight = _diagnosticOptions.light;
  const _knTraceDiagnostics = _diagnosticOptions.trace;
  const _knDeepDiagnostics = _diagnosticOptions.deep;
  const _knRuntimeDiagnostics = !_knPerfLight && _knDeepDiagnostics;
  // Read the shared preference at capture time so live toggles take effect.
  const _knScreenshots = () => window.KNCapture?.allowed() === true;
  const _knLiveFlush = _diagnosticOptions.liveFlush;
  // Local-dev-only: synthesize an Emscripten RuntimeError abort at a selected frame.
  const _forceAbortFrame = (() => {
    const v = parseInt(_urlParams.get('knForceAbort') ?? '', 10);
    return Number.isFinite(v) && v >= 0 ? v : -1;
  })();
  window._knPerfLight = _knPerfLight;

  const _getIceServers = () => window._iceServers || KNState.DEFAULT_ICE_SERVERS;

  // ── Debug log capture ─────────────────────────────────────────────────
  // Intercepts all console.log('[lockstep] ...') calls for remote debugging.
  // Unbounded array — game sessions are finite. Pushed to server on demand.
  const _debugLog = [];
  const _debugLogStart = Date.now();
  let _originalConsoleLog = null;
  (function () {
    _originalConsoleLog = console.log;
    const _origLog = _originalConsoleLog;
    console.log = function () {
      _origLog.apply(console, arguments);
      // Capture [lockstep] and [play] prefixed messages
      if (arguments.length > 0) {
        const first = String(arguments[0]);
        if (
          first.startsWith('[lockstep]') ||
          first.startsWith('[play]') ||
          (arguments.length > 1 && String(arguments[1]).includes('[lockstep]'))
        ) {
          const ts = ((Date.now() - _debugLogStart) / 1000).toFixed(3);
          const parts = [];
          for (let i = 0; i < arguments.length; i++) parts.push(String(arguments[i]));
          _debugLog.push(`[${ts}] ${parts.join(' ')}`);
          if (_debugLog.length > 2000) _debugLog.splice(0, 500);
        }
      }
    };
  })();

  // Input delay in frames -- both peers buffer this many frames of input
  // before applying. Hides network latency: peer has DELAY_FRAMES worth
  // of time to deliver their input before we need it.
  const DEFAULT_DELAY_FRAMES = 2;
  let DELAY_FRAMES = DEFAULT_DELAY_FRAMES;
  // The newest input label a frame before the last mid-match delay change
  // ran (-1: the delay has not changed in this match). A state taken soon
  // after the delay rose holds inputs newer than frame - 1 - DELAY_FRAMES;
  // a resync follow-up's watch counts those too (syncFollowUp.delayOfStateAt).
  let _ranBeforeDelayChange = -1;
  // Called as DELAY_FRAMES changes mid-match, before the frame _frameNum runs:
  // the frames before it ran with `prev`.
  const _noteDelayChange = (prev) => {
    _ranBeforeDelayChange = Math.max(_ranBeforeDelayChange, _frameNum - 1 - prev);
  };
  // Every input, local included, applies at frame + DELAY_FRAMES, so delay
  // is input lag. With predictions live it is sized small (see
  // RB_ROLLBACK_BUDGET_FRAMES) and rollback absorbs the rest of the network
  // trip; lockstep sizes it to the whole trip. Floor is 1 frame either way.
  //
  // Two ceilings, picked at clamp time by the active mode:
  // - Lockstep (predictions paused): DELAY_FRAMES IS input lag the player feels.
  //   Cap at 9 frames, matching Kaillera's de-facto SSB64 max-playable ceiling.
  // - True rollback (predictions live): DELAY_FRAMES is the prediction-window
  //   depth — no input-lag cost. Cap at 12, the engine's natural ceiling
  //   (ring is delay+10, safety freeze fires at delay+8). Past 12 the replay
  //   bursts on misprediction get visibly painful.
  const ROLLBACK_MIN_DELAY_FRAMES = 1;
  const LOCKSTEP_MAX_DELAY_FRAMES = 9;
  // 12 frames covers ~167 ms half-RTT + jitter — fine for the demo's
  // 0-150 ms RTT slider band (which is also the realistic range for
  // competitive netplay). The C engine clamps at 20 internally so a
  // future bump here is rebuild-free, but anything past 150 ms RTT in
  // a fighting game is unplayable for reasons unrelated to the engine.
  const ROLLBACK_MAX_DELAY_FRAMES = 12;
  const _delayCeiling = () => (_predictionsPaused ? LOCKSTEP_MAX_DELAY_FRAMES : ROLLBACK_MAX_DELAY_FRAMES);
  const clampRollbackDelay = (value, fallback = ROLLBACK_MIN_DELAY_FRAMES) => {
    const parsed = parseInt(value, 10);
    if (!Number.isFinite(parsed)) return fallback;
    if (parsed <= 0) return fallback;
    return Math.min(_delayCeiling(), Math.max(ROLLBACK_MIN_DELAY_FRAMES, parsed));
  };

  // Frames of lateness rollback absorbs before delay has to cover the rest.
  // Every input (local too) applies at frame + delay, so delay is input lag
  // the player feels; a remote input arriving L frames after it was made
  // rewinds L - delay frames. GGPO-style split: keep delay small and let
  // rollback take up to this many frames, well under the engine's visible
  // cap (KN_MAX_VISIBLE_ROLLBACK_DEPTH = 7) so jitter spikes still fit.
  // At ~100 ms RTT this gives delay 1; at 200 ms, 4.
  const RB_ROLLBACK_BUDGET_FRAMES = 4;

  // IQR-filtered RTT stats: median and jitter (filtered max - median).
  const _rttStats = (samples) => {
    if (!samples || samples.length === 0) return null;
    const sorted = samples.slice().sort((a, b) => a - b);
    const q1 = sorted[Math.floor(sorted.length * 0.25)];
    const q3 = sorted[Math.floor(sorted.length * 0.75)];
    const iqr = q3 - q1;
    const median = sorted[Math.floor(sorted.length / 2)];
    const lower = q1 - 1.5 * iqr;
    const upper = q3 + 1.5 * iqr;
    const filtered = sorted.filter((s) => s >= lower && s <= upper);
    const filteredMedian = filtered[Math.floor(filtered.length / 2)] || median;
    const filteredMax = filtered[filtered.length - 1] || sorted[sorted.length - 1];
    return { median: filteredMedian, jitter: Math.max(filteredMax - filteredMedian, 0), q1, q3, n: sorted.length };
  };

  // RTT-to-delay formula, shared by the handshake and recomputeDelay() so
  // both pick the same value. Returns a delay-frame integer clamped to
  // [MIN, current ceiling], or null with no samples. `lockstep` is true when
  // nothing is predicted (demo lockstep, ?trueRollback=0): delay must then
  // cover the whole one-way trip. Otherwise rollback covers
  // RB_ROLLBACK_BUDGET_FRAMES of it.
  const _delayFromRttSamples = (samples, lockstep) => {
    const s = _rttStats(samples);
    if (!s) return null;
    const arrivalFrames = Math.ceil((s.median / 2 + s.jitter + 16.67) / 16.67);
    const delay = lockstep ? arrivalFrames : arrivalFrames - RB_ROLLBACK_BUDGET_FRAMES;
    return Math.min(_delayCeiling(), Math.max(ROLLBACK_MIN_DELAY_FRAMES, delay));
  };
  const _delayIsLockstep = () => _predictionsPaused || !RB_TRUE_ROLLBACK;

  // Re-runs delay negotiation against the CURRENT per-peer RTT samples and
  // ceiling. The global _rttSamples is frozen at game start so reading it
  // mid-match returns stale samples — for live re-tuning we aggregate
  // peer.rttSamples (which seedSyntheticRtt and the production WebRTC ping
  // path both keep fresh).
  //
  // The formula is mode-aware (see _delayFromRttSamples): rollback covers
  // RB_ROLLBACK_BUDGET_FRAMES of the trip when predictions are live;
  // lockstep sizes delay to the whole trip.
  // Live RTT-driven delay re-tune is opt-in. Default OFF so production keeps
  // the original "negotiate once at handshake, freeze for the match" behavior
  // (real WANs drift by a few ms but not enough to justify mid-match delay
  // changes; muscle-memory expectations beat marginal optimization there).
  // The demo opts in via setDelayRetuneEnabled(true) AFTER _finishAutopilot
  // so scripted autopilot inputs aren't shifted out of their press windows
  // by mid-setup recomputes.
  let _delayRetuneEnabled = false;
  // Set when C refused a delay change mid-replay; the tick retries it.
  let _delayRetunePending = false;
  const _recomputeDelay = () => {
    if (!_delayRetuneEnabled) return;
    const hasRollback = !!window.EJS_emulator?.gameManager?.Module?._kn_pre_tick;
    if (!hasRollback) return;
    const players = Object.values(_peers).filter((p) => p?.slot !== null && p?.slot !== undefined);
    if (players.length === 0) return; // solo mode: no negotiation needed
    // Aggregate live peer samples — _rttSamples is frozen at game start
    // and won't reflect mid-match RTT changes (slider in demo, real
    // network drift in production).
    const liveSamples = [];
    for (const p of players) if (p.rttSamples?.length) liveSamples.push(...p.rttSamples);
    if (liveSamples.length === 0) return;
    liveSamples.sort((a, b) => a - b);
    const lockstep = _delayIsLockstep();
    const ownDelay = _delayFromRttSamples(liveSamples, lockstep);
    if (ownDelay == null) return;
    let maxDelay = ownDelay;
    // The worst peer link sets the delay.
    for (const p of players) {
      const peerDelay = _delayFromRttSamples(p.rttSamples, lockstep);
      if (peerDelay != null && peerDelay > maxDelay) maxDelay = peerDelay;
    }
    _delayRetunePending = false;
    if (maxDelay !== DELAY_FRAMES) {
      const prev = DELAY_FRAMES;
      // Push the new delay to the C engine first so its apply_frame math
      // reflects the same prediction window. C refuses while a replay is in
      // flight; then keep the old delay in JS too (JS and C must apply
      // inputs with the same delay) and retry at the next tick with no
      // replay running. Previously JS switched anyway, and since the next
      // tune then saw no change, the two stayed out of step.
      const cMod = window.EJS_emulator?.gameManager?.Module;
      if (cMod?._kn_set_delay_frames) {
        const accepted = cMod._kn_set_delay_frames(maxDelay);
        if (accepted !== maxDelay) {
          _syncLog(`kn_set_delay_frames(${maxDelay}) returned ${accepted} (replay in flight, retrying next tick)`);
          _delayRetunePending = true;
          return DELAY_FRAMES;
        }
      }
      _noteDelayChange(prev);
      DELAY_FRAMES = maxDelay;
      if (window.showEffectiveDelay) window.showEffectiveDelay(ownDelay, maxDelay);
      _syncLog(
        `delay re-tuned: ${prev} -> ${maxDelay} (own=${ownDelay} ceiling=${_delayCeiling()} ` +
          `mode=${_predictionsPaused ? 'lockstep' : 'rollback'} samples=${liveSamples.length})`,
      );
    }
    return maxDelay;
  };

  let _onExtraDataChannel = null;
  let _onUnhandledMessage = null;

  let _rttSamples = [];
  let _rttMedian = 0; // stored for rollback-aware delay recalculation at game start
  // _rttJitter removed — IQR-based jitter computed inline where needed
  let _rttComplete = false;
  let _rttPeersComplete = 0;
  let _rttPeersTotal = 0;
  const _repeatInputHistoryChannels = new WeakSet();

  const startRttMeasurement = (peer) => {
    peer._rttSamples = [];
    peer._rttPingCount = 0;
    peer._rttComplete = false;
    _rttPeersTotal++;
    sendNextPing(peer);
  };

  // Every path that finishes RTT (all peers done, a send failed, START_WAIT_RTT_MS) ends here.
  // checkAllLockstepReady withholds lockstep-ready until _rttComplete, so announce and re-check.
  const _finishRttMeasurement = (reason) => {
    if (_rttSamples.length > 0) {
      _rttSamples.sort((a, b) => a - b);
      const median = _rttSamples[Math.floor(_rttSamples.length / 2)];
      _rttMedian = median;
      // Lockstep default — rollback-aware recalculation happens at game start
      const delay = Math.min(9, Math.max(2, Math.ceil(median / 16.67)));
      if (window.setAutoDelay) window.setAutoDelay(delay);
      _rttComplete = true;
      _syncLog(`RTT median: ${median.toFixed(1)}ms samples: ${_rttSamples.length} -> auto delay: ${delay} (${reason})`);
    } else {
      // No samples (e.g. the start-wait timeout fired first): no RTT data, so delay uses the preference.
      _rttMedian = 0;
      _rttComplete = true;
      _syncLog(`RTT measurement complete with no samples (${reason})`);
    }
    if (_phase === PHASE_LOCKSTEP_READY) {
      broadcastLockstepReady();
      checkAllLockstepReady();
    }
  };

  const sendNextPing = (peer) => {
    if (peer._rttPingCount >= 22) {
      peer._rttComplete = true;
      // Copy per-peer samples into peer.rttSamples for getInfo()
      peer.rttSamples = peer._rttSamples.slice().sort((a, b) => a - b);
      // Accumulate into global _rttSamples
      for (const s of peer._rttSamples) {
        _rttSamples.push(s);
      }
      _rttPeersComplete++;
      // When all peers are done, compute auto delay from max median across peers
      if (_rttPeersComplete >= _rttPeersTotal) _finishRttMeasurement('all-peers-done');
      // Delay stays fixed for the session — changing it mid-match breaks
      // muscle memory for combo timing. Input stalls and resync handle
      // transient latency spikes instead.
      return;
    }
    try {
      const ping = { type: 'delay-ping', ts: performance.now() };
      if (window.KNDesync?.packedDigestType) ping.packedDigestV1 = true;
      const historyCap = window.KNCore.repeatedInputHistoryCap;
      if (historyCap) ping[historyCap] = true;
      peer.dc.send(JSON.stringify(ping));
    } catch (_) {
      peer._rttComplete = true;
      _rttPeersComplete++;
      // A failed send still counts toward "all peers done", or _rttComplete never gets set.
      if (_rttPeersComplete >= _rttPeersTotal) _finishRttMeasurement('send-failure');
    }
  };

  const handleDelayPong = (ts, peer) => {
    const rtt = performance.now() - ts;
    peer._rttPingCount++;
    // Discard first 2 samples (WebRTC connection warmup / ICE overhead)
    if (peer._rttPingCount > 2) {
      peer._rttSamples.push(rtt);
    }
    sendNextPing(peer); // completion (incl. broadcast + re-check) handled by _finishRttMeasurement
  };

  const _checkpointCaps = new Set();
  const RECONNECT_PROOF_CAP = 'reconnectProofV1';
  const RECONNECT_PROOF_REQUEST = 'reconnect-sync-request-v1';
  const _reconnectProofPeers = new Map();
  const _reconnectProofStatus = (sid) => _reconnectProofPeers.get(_knownPlayers[sid]?.socketId || sid);
  const KN_INPUT_MODEL = 2;
  const _localRollbackCaps = () => {
    const mod = window.EJS_emulator?.gameManager?.Module;
    // Capability 2 = true rollback with every slot (local included) applied at
    // frame - delay. v1 applied local input at the current frame, which made
    // peers diverge; a v1 core no longer enables true rollback here.
    const trueRollbackCore = !!mod?._kn_get_true_rollback_capability && mod._kn_get_true_rollback_capability() === 2;
    const stateBackend =
      RB_ROLLBACK_STATE_BACKEND === 'split-rdram' && !!mod?._kn_set_state_backend ? 'split-rdram' : 'retro';
    return {
      rdpReplaySkip: !!mod?._kn_set_skip_rdp_replay && RB_SKIP_RDP_DURING_REPLAY,
      trueRollback: trueRollbackCore && RB_TRUE_ROLLBACK,
      // Which frame each peer applies its own input on. Tabs from before
      // this field applied local input `delay` frames earlier than their
      // peers did; they don't send it, so pairing with one is refused.
      inputModel: KN_INPUT_MODEL,
      stateBackend,
      startupDrain: typeof mod?.knWaitForManualSchedulerIdle === 'function',
      // Always true now. Tabs from before the Remix menu lockstep was
      // removed still refuse a peer that doesn't send it.
      remixMenuRollback: true,
      // This page runs a roster's controller mask from an agreed frame
      // (specs/controller_mask.qnt); a page without it applies it at once.
      [window.KNCore.controllerMask.MASK_CAP]: true,
      [window.KNCore.checkpoint.CHECKPOINT_CAP]: true,
      [RECONNECT_PROOF_CAP]: true,
    };
  };

  const broadcastLockstepReady = () => {
    const dl = window.getDelayPreference ? window.getDelayPreference() : DEFAULT_DELAY_FRAMES;
    const fixedDelay = window.getFixedDelayPreference?.();
    const caps = _localRollbackCaps();
    for (const p of Object.values(_peers)) {
      // Not to a player left out of this start: its channel may be kept open
      // so that it hears it is out, and a page from before `left-out:` would
      // take this word and run a match of its own from frame 0.
      if (_phase < PHASE_RUNNING && _leftOutOfStart.has(p.slot)) continue;
      if (p.dc && p.dc.readyState === 'open' && p.slot !== null && p.slot !== undefined) {
        try {
          p.dc.send(
            JSON.stringify({ type: 'lockstep-ready', delay: dl, fixedDelay, extraDelay: _extraInputDelay, caps }),
          );
        } catch (_) {}
      }
    }
  };

  // Two-stage stall timeout:
  //   Stage 1 (0 – MAX_STALL_MS): stall waiting for remote input.
  //   Stage 2 (MAX_STALL_MS – MAX_STALL_MS + RESEND_TIMEOUT_MS): send
  //     "resend:<frame>" to the missing peer and keep stalling.
  //   Hard timeout: fabricate 0 for all missing slots and advance.
  //     Always 0, never _lastKnownInput — different players may have
  //     received different "last" inputs due to network timing.
  const MAX_STALL_MS = 3000;
  const RESEND_TIMEOUT_MS = 2000;
  // I1: _rbPendingInit deadline (MF2). A guest with no delay from the host by
  // then stops and says so (KNCore.guestStartStep, specs/engine_start.qnt);
  // one with the delay arms with it at its own frame. Well past the time
  // between two pages' starts, since a host that arms after it is passed
  // leaves the guest stopped.
  const RB_INIT_TIMEOUT_MS = 10000;
  // I1 (MF5): late-join state transfer + decompression deadline.
  // Host pauses tick loop for up to LATE_JOIN_TIMEOUT_MS waiting for
  // joiner's ready signal; joiner wraps decompression in a
  // Promise.race to prevent unbounded worker hangs.
  const LATE_JOIN_TIMEOUT_MS = 15000;
  // Frames to wait for peers' first input before giving up on boot sync.
  // During this window, connected peers are treated as input peers even
  // before their first packet arrives — prevents host from advancing
  // frames 0..DELAY with fabricated zeros while guest sends real input,
  // which would seed permanent hash divergence and force continuous resyncs.
  const BOOT_GRACE_FRAMES = 120;
  const _lastKnownInput = {}; // slot -> last input mask received from that peer

  // -- Direct memory input layout -----------------------------------------------
  //
  // Layout: int32[20][4] -- 20 buttons x 4 players
  // Button stride: 20 bytes (gap between button N and button N+1 for same player)
  // Player stride: 4 bytes (gap between player 0 and player 1 for same button)
  //
  // The base address changes with each WASM compilation, so we auto-discover it
  // at startup by calling _simulate_input and detecting which byte changed.
  // Fallback: 715364 (CDN core address).

  let INPUT_BASE = 715364; // auto-discovered at startup

  // -- External modules (grabbed once, used by local refs) ---------------------
  const _audio = window.KNAudio;
  const _diag = window.KNDiag;

  // -- State -----------------------------------------------------------------

  let socket = null;
  let _playerSlot = -1; // 0-3 for players, null for spectators
  let _isSpectator = false;
  let _useCRollback = false; // true when C-level rollback engine is active
  // Lockstep: the C engine runs but predicts nothing; a frame runs only with
  // every player's input for it. Set for the whole match when the host picked
  // lockstep (config.lockstep), or toggled by the demo page.
  let _predictionsPaused = false;
  // The mode this page plays, as the logs and the info panel name it.
  const _modeName = () => (_predictionsPaused ? 'classic' : 'rollback');
  // For the current apply frame, keep a separate wait start for each missing slot.
  // A slot's deadline can expire while another slot is still blocking the frame.
  let _lockstepWaitFrame = -1;
  const _lockstepWaitAt = new Map();
  let _lockstepWaitLastLogAt = 0;
  let _demoMode = false; // demo-only: disable C pacing-throttle so the engine runs full speed, predicts, and rolls back visibly under simulated lag (instead of pacing to match the slow peer, which feels identical to lockstep)
  let _rbReplayLogged = false; // prevents log spam during amortized replay
  // Tracks step count within the current rollback's replay catch-up.
  // Reset at rollback start; incremented at each replay step. Used to
  // detect "this step is the last one" so we can flip kn_headless=0
  // before it runs and let the canvas paint the corrected frame F at
  // end of that tick instead of deferring to the next forward tick.
  let _replayStepsThisRollback = 0;
  let _replayOriginalDepth = 0;
  let _lastReplayRemaining = 0;
  // Hash-based paint suppression telemetry. At rollback START, capture
  // kn_gameplay_hash(rollback_target_frame) — that's the hash of the
  // pre-rollback (predicted) state at frame N as it currently sits in
  // the ring slot. After replay completes, compare to the post-rollback
  // hash at the same frame. When they're EQUAL the rollback was
  // visually a no-op (typically: stick-jitter mispredict where the
  // gameplay-hash addresses didn't budge), so paint-last-replay-frame's
  // brief "predicted -> corrected" twitch is showing the user a
  // transition that doesn't exist. Suppress the paint in that case
  // and let the next normal tick paint frame N+1 naturally — the user
  // sees one transition instead of two and no more "flash".
  // For visually-different rollbacks (real character correction) we
  // also suppress here: the visible delta between predicted and
  // corrected within ~16 ms then between corrected and N+1 within
  // another 16 ms reads as a "double-tap" jitter; skipping the early
  // paint converts that into a single bigger transition (predicted ->
  // N+1) which the eye integrates as motion rather than glitch.
  // Net: trade ~16 ms of perceived latency for visibly smoother
  // post-rollback transitions.
  //
  // 2026-05-05 real-video instrumentation correlated localized flash
  // anomalies with hash-equal/no-op rollback paints under the legacy
  // path. Default to the smoother suppression path; opt back into the
  // legacy fast-paint behavior with ?paintLastReplayFrame=1.
  const RB_PAINT_LAST_REPLAY_FRAME = (() => {
    try {
      const raw = _urlParams.get('paintLastReplayFrame') ?? localStorage.getItem('kn-paint-last-replay-frame');
      if (raw === '1') return true;
      if (raw === '0') return false;
    } catch (_) {}
    return false;
  })();
  let _rollbackPreHash = 0;
  let _rollbackPreHashFrame = -1;
  // Telemetry counters — exposed via knAdaptiveDebug() too for headless tests.
  let _rollbackHashEqualCount = 0;
  let _rollbackHashDifferCount = 0;
  let _rollbackHashUnknownCount = 0;
  let _rbVisualFreezeOverlay = null; // canvas copy shown while replay frames render underneath
  let _rbVisualFreezeCtx = null;
  let _rbVisualSnapshotCanvas = null; // last live pre-rollback frame, captured before state restore
  let _rbVisualSnapshotCtx = null;
  let _rbVisualCandidateCanvas = null;
  let _rbVisualCandidateCtx = null;
  let _rbVisualProbeCanvas = null;
  let _rbVisualProbeCtx = null;
  let _rbVisualSnapshotFrame = -1;
  let _rbVisualFreezeActive = false;
  let _rbVisualFreezeHideTimer = 0;
  let _rbVisualFreezeFailures = 0;
  let _rbVisualFreezeSerial = 0;
  let _rbRdpSkipActive = false;
  let _rbFullHeadlessActive = false;
  let _rbAudioOutputSkipActive = false;
  // Telemetry counters — exposed via knAdaptiveDebug() for headless tests.
  let _rbAudioOutputSkipEnableCount = 0;
  let _rbAudioOutputSkipDisableCount = 0;
  const RB_VISUAL_SNAPSHOT_MAX_AGE_FRAMES = 30;
  const RB_VISUAL_SNAPSHOT_INTERVAL_FRAMES = 4;
  // Max replay frames per JS tick during catch-up. Burst=1 means at most one
  // game frame replayed per tick — bounds each tick's blocking time to one
  // sim step (~5-8 ms) and spreads a 12-frame deep replay across 12 ticks
  // (200 ms) instead of compressing 4 frames into a single tick that visibly
  // overruns the 16.67 ms frame budget.
  // Measured at 200 ms simulated RTT: dropping from 4 → 1 cuts visible
  // sub-20 fps pauses from ~36/20 s to 1/20 s and lifts p10 fps from 19 → 54
  // — nearly eliminating the cyclical "freezing" without changing avg fps.
  // Override via ?replayBurst=N to test other values.
  // ── Adaptive replay burst sizing (measurement-driven) ────────────
  // Self-tunes the per-replay-tick frame count from observed wall-clock
  // tick durations. Avoids the trap of estimate-driven sizing (median
  // step cost) which can't tell whether the next tick will spike past
  // vsync on a slow machine.
  //
  // Algorithm: start at the SAFE baseline (burst=2). After each replay
  // tick, observe its wall-clock duration:
  //   - duration > VSYNC_LIMIT (16.67 ms) → browser dropped a paint;
  //     IMMEDIATELY decrement cap and reset probation.
  //   - duration ≤ PROBE_SAFE_MS (13.5 ms) → real headroom. Count
  //     consecutive safe ticks; after PROBE_THRESHOLD of them, AND
  //     only if the median estimate also says cap+1 fits, tentatively
  //     increment cap. If that increment overshoots, immediately
  //     decrement back.
  //   - duration in mid-band → reset probation counter (no commitment).
  //
  // Net effect: cap settles at the highest value that this specific
  // machine's per-step cost can sustain without ever overshooting
  // vsync. Slower machines stay at burst=2; faster machines climb to
  // burst=3 or higher after sustained safe operation.
  //
  // ?replayBurst=N (1-8) forces a static value (disables adaptation).
  const RB_VSYNC_USABLE_MS = 14;
  const RB_BURST_PROBE_VSYNC_LIMIT_MS = 16.67;
  const RB_BURST_PROBE_SAFE_MS = 13.5;
  const RB_BURST_PROBE_THRESHOLD = 8;
  const RB_REPLAY_BURST_HARD_CAP = 8;
  const RB_REPLAY_BURST_STATIC = (() => {
    try {
      const raw = _urlParams.get('replayBurst') ?? localStorage.getItem('kn-replay-burst');
      if (raw === null) return 0; // 0 = adaptive
      const parsed = parseInt(raw, 10);
      if (!Number.isFinite(parsed) || parsed <= 0) return 0;
      return Math.max(1, Math.min(RB_REPLAY_BURST_HARD_CAP, parsed));
    } catch (_) {
      return 0;
    }
  })();
  // Per-step cost sliding window. Tracks both median (typical cost)
  // and p90 (tail-risk estimate). Median used for diagnostics; p90
  // used for the adaptive sizer's "should we climb" check, because
  // the burst cap has to survive worst-case ticks, not just typical
  // ones. Using median here was the bug that caused vsync overruns
  // when the long tail spiked the actual tick over the budget.
  const STEP_COST_WINDOW = 60; // ~1 s at 60 Hz
  const _stepCostHistory = [];
  let _stepCostMedianMs = 4.5;
  let _stepCostP90Ms = 5.5;
  let _stepCostStatsDirty = false;
  const _recomputeStepCostStats = () => {
    if (!_stepCostHistory.length) {
      _stepCostMedianMs = 4.5;
      _stepCostP90Ms = 5.5;
      return;
    }
    const sorted = _stepCostHistory.slice().sort((a, b) => a - b);
    _stepCostMedianMs = sorted[Math.floor(sorted.length / 2)];
    _stepCostP90Ms = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.9))];
  };
  // Measurement-driven burst cap. Starts at 2 (the safe baseline).
  // After each replay tick we observe its wall-clock duration:
  //   - If a tick exceeded vsync (>16.67 ms) the browser dropped a
  //     paint and the user perceives a worse freeze than burst=2 — so
  //     we IMMEDIATELY drop the cap one step and require a fresh
  //     probation window before climbing back.
  //   - If RB_BURST_PROBE_THRESHOLD consecutive replay ticks landed
  //     comfortably under vsync (≤ RB_BURST_PROBE_SAFE_MS) AND the
  //     step-cost median estimate still suggests headroom, we tentatively
  //     try cap+1 on the next rollback. If that overshoots vsync we
  //     immediately back off; otherwise the new cap sticks.
  // Net effect: the demo defaults to safe burst=2, then probes upward
  // and stays at the highest cap that doesn't overshoot vsync on this
  // specific machine. No estimate-based commitments, just feedback.
  // Conservative adaptive cap. Starts at the SAFE baseline (burst=2),
  // climbs only after the PROBE_THRESHOLD consecutive replay ticks all
  // landed comfortably under vsync AND the p90 step-cost estimate
  // suggests cap+1 still fits. p90 (not median) for the sizing check
  // because what matters is whether the long-tail tick survives the
  // budget, not the typical one. Cap-blacklist remembers caps that
  // overshot at any point this session — never tries them again.
  let _adaptiveBurstCap = 2;
  let _adaptiveBurstCeiling = RB_REPLAY_BURST_HARD_CAP; // shrinks when an overshoot is observed
  let _consecutiveSafeReplayTicks = 0;
  // Defense against the wouldFit math being lied to. The performance.now()
  // override at ~10537 returns kn_get_cycle_time_ms during deterministic
  // steps, and under heavy concurrent JS load (background captures,
  // backgrounded tabs with throttled timers) the real-time samples used
  // for _stepCostP90Ms can briefly read suspiciously low. Without a floor
  // the wouldFit check `target * max(1.5, p90)` lets burst climb all the
  // way to the hard cap while real per-step cost is still 4-5 ms. The
  // resulting burst-of-8 tick costs ~40 ms wall-clock, dropping paints
  // and producing visible freezes that don't match the configured cap.
  // Floor projection at the typical SoftFloat step cost (~3.5 ms) so the
  // wouldFit check stays conservative even when the running estimate is
  // off; the real overshoot path (line ~1023) still owns the actual safety
  // — this just keeps an artifact-low estimate from skipping past it.
  const RB_STEP_COST_PROJECTION_FLOOR_MS = 3.5;
  const _observeReplayTick = (tickMs) => {
    if (RB_REPLAY_BURST_STATIC > 0) return; // user override; don't adapt
    if (tickMs > RB_BURST_PROBE_VSYNC_LIMIT_MS) {
      // Overshoot — browser dropped a paint. Permanently lower the
      // ceiling so we don't try this cap again, then back off.
      _adaptiveBurstCeiling = Math.max(1, _adaptiveBurstCap - 1);
      _adaptiveBurstCap = _adaptiveBurstCeiling;
      _consecutiveSafeReplayTicks = 0;
      return;
    }
    if (tickMs <= RB_BURST_PROBE_SAFE_MS) {
      _consecutiveSafeReplayTicks++;
      if (_consecutiveSafeReplayTicks >= RB_BURST_PROBE_THRESHOLD) {
        const target = _adaptiveBurstCap + 1;
        const projectedStep = Math.max(RB_STEP_COST_PROJECTION_FLOOR_MS, _stepCostP90Ms);
        const wouldFit = target * projectedStep <= RB_VSYNC_USABLE_MS;
        if (wouldFit && target <= _adaptiveBurstCeiling) {
          _adaptiveBurstCap = target;
          _consecutiveSafeReplayTicks = 0;
        }
      }
    } else {
      _consecutiveSafeReplayTicks = 0;
    }
  };
  const _adaptiveReplayBurst = () => {
    if (RB_REPLAY_BURST_STATIC > 0) return RB_REPLAY_BURST_STATIC;
    if (_stepCostStatsDirty) {
      _recomputeStepCostStats();
      _stepCostStatsDirty = false;
    }
    return Math.max(1, Math.min(RB_REPLAY_BURST_HARD_CAP, _adaptiveBurstCap));
  };
  // Diagnostic accessor — call window.knAdaptiveDebug() in the console
  // to inspect what the adaptive sizer is currently computing.
  if (_isLocalDev) {
    window.knAdaptiveDebug = () => {
      if (_stepCostStatsDirty) _recomputeStepCostStats();
      const burst = _adaptiveReplayBurst();
      return {
        stepCostMedianMs: +_stepCostMedianMs.toFixed(2),
        stepCostHistorySize: _stepCostHistory.length,
        vsyncUsableMs: RB_VSYNC_USABLE_MS,
        hardCap: RB_REPLAY_BURST_HARD_CAP,
        staticOverride: RB_REPLAY_BURST_STATIC,
        adaptiveBurst: burst,
        adaptiveBudgetMs: +(burst * Math.max(1.5, _stepCostMedianMs)).toFixed(2),
        consecutiveSafeReplayTicks: _consecutiveSafeReplayTicks,
        // Hash-based paint-suppression telemetry. equal = visual no-op
        // rollbacks (would have been redundant paints under the legacy
        // paint-last-replay-frame path). differ = real state corrections.
        // unknown = pre-hash unavailable (common at boot / first rollback
        // before ring populates).
        rollbackHashEqual: _rollbackHashEqualCount,
        rollbackHashDiffer: _rollbackHashDifferCount,
        rollbackHashUnknown: _rollbackHashUnknownCount,
        paintLastReplayFrame: RB_PAINT_LAST_REPLAY_FRAME,
        // Audio-output skip during replay (Mode 1 perf): each enable
        // pairs with a disable. If counts diverge, the lifecycle has a
        // leak. enableCount also doubles as "rollbacks that toggled
        // the flag" for cross-checking against rollbackEventsTotal.
        replayAudioOutputSkip: RB_SKIP_AUDIO_OUTPUT_DURING_REPLAY,
        replayAudioOutputSkipEnableCount: _rbAudioOutputSkipEnableCount,
        replayAudioOutputSkipDisableCount: _rbAudioOutputSkipDisableCount,
      };
    };
  }
  // Diagnostic-only: ?tickProfile=1 records per-tick phase costs to a
  // circular buffer at window.__knTickProfile so a probe can identify
  // which phase dominates tick time. Off by default; recording costs
  // ~5 performance.now() calls per tick when on, ~0 when off.
  const RB_CANVAS_CADENCE = _diagnosticOptions.cadence;
  const RB_TICK_PROFILE = _diagnosticOptions.tickProfile;
  if (RB_TICK_PROFILE) window.__knTickProfile = [];
  let _canvasCadence = null;
  const _resetCanvasCadence = () => {
    if (!RB_CANVAS_CADENCE || _phase !== PHASE_RUNNING) return;
    _canvasCadence?.stop();
    _canvasCadence = window.KNCore.canvasCadence.start(document.querySelector('#game canvas'), {
      frame: () => _frameNum,
      captureAllowed: _knScreenshots,
      ticks: () => window.__knTickProfile,
    });
  };
  const _logCanvasCadence = () => {
    if (_canvasCadence) _syncLog('CANVAS-CADENCE ' + JSON.stringify(_canvasCadence.summary()));
  };
  const _stopCanvasCadence = () => {
    if (!_canvasCadence) return;
    _logCanvasCadence();
    _canvasCadence.stop();
    _canvasCadence = null;
  };
  const _periodicSyncLog = () => {
    _logCanvasCadence();
    _flushSyncLog();
  };
  let _qualityWindow = null;
  let _lastQuality = null;
  const _startQualityWindow = (at = performance.now()) => {
    _qualityWindow = !document.hidden && _modeName() === 'rollback' ? window.KNCore.createGameplayQuality?.(at) : null;
    _lastQuality = null;
  };
  const _gameplayQuality = () => _qualityWindow?.summary(performance.now(), _hudPingMs()) ?? _lastQuality;
  const _finishQualityWindow = () => {
    _lastQuality = _gameplayQuality();
    _qualityWindow = null;
  };
  const _pushTickProfile = (rec, finishedAt) => {
    _qualityWindow?.record(rec, finishedAt);
    if (!RB_TICK_PROFILE) return;
    const buf = window.__knTickProfile;
    if (!buf) return;
    rec.at = performance.now();
    buf.push(rec);
    if (buf.length > 1200) buf.splice(0, buf.length - 1200);
  };

  // ── Rollback root-cause probe (?rbProbe=1) ────────────────────
  // Records per-tick: wall-clock time, engine sim frame, replay
  // depth remaining, tick path, and a cheap canvas-pixel hash.
  // Discriminates between three competing hypotheses for visible
  // pause:
  //   (a) Engine sim freezes — rb_frame doesn't advance for N ticks.
  //   (b) Sim runs but RDP doesn't paint — rb_frame advances, hash
  //       stays constant.
  //   (c) Single corrupted frame — hash flips to a wrong value for
  //       one tick, then back.
  // Call window.knProbeRollback() in console for an analysis around
  // the most recent rollback boundary.
  const RB_PROBE = _diagnosticOptions.rollbackProbe;
  if (RB_PROBE) window.__knRbProbe = [];
  let _probeHashCanvas = null;
  let _probeHashCtx = null;
  const _probeCanvasHash = () => {
    if (!RB_PROBE || !window.KNCapture?.allowed()) return null;
    try {
      const src = _findRollbackVisualCanvas?.();
      if (!src) return null;
      if (!_probeHashCanvas) {
        _probeHashCanvas = document.createElement('canvas');
        _probeHashCanvas.width = 8;
        _probeHashCanvas.height = 6;
        _probeHashCtx = _probeHashCanvas.getContext('2d', { willReadFrequently: true });
      }
      _probeHashCtx.clearRect(0, 0, 8, 6);
      _probeHashCtx.drawImage(src, 0, 0, 8, 6);
      const d = _probeHashCtx.getImageData(0, 0, 8, 6).data;
      let h = 0x811c9dc5;
      for (let i = 0; i < d.length; i++) h = Math.imul(h ^ d[i], 16777619);
      return h | 0;
    } catch (_) {
      return null;
    }
  };
  const _pushRbProbe = (path) => {
    if (!RB_PROBE) return;
    const buf = window.__knRbProbe;
    if (!buf) return;
    const tickMod = window.EJS_emulator?.gameManager?.Module;
    buf.push({
      t: performance.now(),
      jsF: _frameNum | 0,
      rbF: tickMod?._kn_get_frame?.() ?? -1,
      rep: tickMod?._kn_get_replay_depth?.() ?? 0,
      path,
      hash: _probeCanvasHash(),
    });
    if (buf.length > 1200) buf.splice(0, buf.length - 1200);
  };
  if (_isLocalDev) {
    window.knProbeRollback = (lookbackTicks = 60, lookaheadTicks = 60) => {
      const buf = window.__knRbProbe || [];
      if (!buf.length) return { error: 'no samples — load with ?rbProbe=1 and play through a rollback first' };
      // Find the most recent rollback boundary: a tick where path === 'replay'
      // or where rep transitions from 0 to >0.
      let rbIdx = -1;
      for (let i = buf.length - 1; i >= 0; i--) {
        if (buf[i].path === 'replay') {
          rbIdx = i;
          break;
        }
      }
      if (rbIdx < 0) return { error: 'no rollback found in last 1200 ticks' };
      // Walk back to the FIRST replay tick of this rollback streak.
      while (rbIdx > 0 && buf[rbIdx - 1].path === 'replay') rbIdx--;
      const start = Math.max(0, rbIdx - lookbackTicks);
      const end = Math.min(buf.length, rbIdx + lookaheadTicks);
      const window_ = buf.slice(start, end);
      const rbStart = window_.findIndex((r) => r.path === 'replay');
      // Compute deltas between consecutive ticks
      const out = window_.map((r, i) => {
        const prev = i > 0 ? window_[i - 1] : null;
        return {
          ...r,
          dt: prev ? +(r.t - prev.t).toFixed(1) : 0,
          d_jsF: prev ? r.jsF - prev.jsF : 0,
          d_rbF: prev ? r.rbF - prev.rbF : 0,
          hashChanged: prev && r.hash !== null && prev.hash !== null ? r.hash !== prev.hash : null,
          relTick: i - rbStart,
        };
      });
      // Summary: during the replay streak, did hash change? did rbF advance?
      const replayTicks = out.filter((r) => r.path === 'replay');
      const replayDuration = replayTicks.length ? replayTicks[replayTicks.length - 1].t - replayTicks[0].t : 0;
      const replayCanvasAvailable = replayTicks.length > 0 && replayTicks.every((r) => r.hashChanged !== null);
      const replayHashChanges = replayTicks.filter((r) => r.hashChanged === true).length;
      const replayRbAdvance = replayTicks.reduce((s, r) => s + (r.d_rbF || 0), 0);
      // Post-replay: track when canvas finally paints a fresh frame.
      const postReplay = out.filter((r) => r.relTick >= replayTicks.length && r.relTick < replayTicks.length + 10);
      const postCanvasAvailable = postReplay.length > 0 && postReplay.every((r) => r.hashChanged !== null);
      const firstPostHashChange = postReplay.find((r) => r.hashChanged === true);
      return {
        rollbackBoundary: { tickIdx: rbIdx, depth: replayTicks.length },
        replayWindow: {
          ticks: replayTicks.length,
          wallClockMs: +replayDuration.toFixed(1),
          gameFrameAdvance: replayRbAdvance,
          canvasSamplesAvailable: replayCanvasAvailable,
          canvasHashChanges: replayCanvasAvailable ? replayHashChanges : null,
          interpretation: !replayCanvasAvailable
            ? 'Canvas sampling unavailable — no paint verdict'
            : replayHashChanges === 0 && replayRbAdvance > 0
              ? 'Sim advanced but canvas frozen — RDP/headless path is suppressing paint'
              : replayHashChanges === 0 && replayRbAdvance === 0
                ? 'Sim stalled AND canvas frozen — engine pacing or stall'
                : replayHashChanges > 0
                  ? 'Canvas painted ' + replayHashChanges + ' fresh frames during replay — visible rewind'
                  : '?',
        },
        postReplay: {
          canvasSamplesAvailable: postCanvasAvailable,
          firstPaintAfterRelTick: !postCanvasAvailable
            ? null
            : firstPostHashChange
              ? firstPostHashChange.relTick - replayTicks.length
              : -1,
          firstPaintAfterMs: !postCanvasAvailable
            ? null
            : firstPostHashChange
              ? +(firstPostHashChange.t - (replayTicks[replayTicks.length - 1]?.t ?? 0)).toFixed(1)
              : -1,
        },
        timeline: out,
      };
    };
  }
  // Console helper: window.knTickProfileSummary() returns a digest of the
  // last N ticks (default 600 = 10 s at 60 Hz). Use after enabling
  // ?tickProfile=1 and playing through the stuttery period.
  if (_isLocalDev) {
    window.knTickProfileSummary = (n = 600) => {
      const buf = window.__knTickProfile || [];
      if (!buf.length) return { error: 'no samples — load with ?tickProfile=1' };
      const slice = buf.slice(-n);
      const pickField = (arr, key) => arr.map((r) => r[key]).filter((v) => Number.isFinite(v));
      const pct = (arr, p) => {
        if (!arr.length) return null;
        const sorted = [...arr].sort((a, b) => a - b);
        return +sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p))].toFixed(2);
      };
      const stats = (arr) =>
        arr.length
          ? {
              count: arr.length,
              median: pct(arr, 0.5),
              p95: pct(arr, 0.95),
              p99: pct(arr, 0.99),
              max: +Math.max(...arr).toFixed(2),
            }
          : { count: 0 };
      const normal = slice.filter((r) => r.path === 'normal');
      const replay = slice.filter((r) => r.path === 'replay');
      const pacing = slice.filter((r) => r.path === 'pacing');
      const overVsync = slice.filter((r) => r.total > 16.67);
      const dominantPhase = {};
      for (const r of overVsync.filter((r) => r.path === 'normal')) {
        const phases = [
          ['preTick', r.preTick],
          ['preStep', r.preStep],
          ['step', r.step],
          ['postStep', r.postStep],
        ];
        phases.sort((a, b) => b[1] - a[1]);
        dominantPhase[phases[0][0]] = (dominantPhase[phases[0][0]] || 0) + 1;
      }
      // Game frames advanced per wall-clock second over the window: 60 means
      // replay and pacing cost no game time; below 60 is the FPS drop.
      const first = slice[0];
      const last = slice[slice.length - 1];
      const spanMs = last.at - first.at;
      const gameFps =
        spanMs > 0 && Number.isFinite(first.f) ? +(((last.f - first.f) * 1000) / spanMs).toFixed(1) : null;
      const stall = slice.filter((r) => r.path === 'stall');
      return {
        sampled: slice.length,
        gameFps,
        // A waiting tick spends a slot. A long scheduler interruption can
        // also drop wall-clock slots.
        stalls: { ticks: stall.length, gap: stall.filter((r) => r.gap).length, adv: stats(pickField(stall, 'adv')) },
        droppedSlots: typeof _tickDroppedSlots === 'number' ? _tickDroppedSlots : null,
        pathDist: { normal: normal.length, replay: replay.length, pacing: pacing.length, stall: stall.length },
        normal: {
          total: stats(pickField(normal, 'total')),
          step: stats(pickField(normal, 'step')),
          preTick: stats(pickField(normal, 'preTick')),
          postStep: stats(pickField(normal, 'postStep')),
        },
        replay: {
          total: stats(pickField(replay, 'total')),
          burstMs: stats(pickField(replay, 'burstMs')),
          burstSteps: stats(pickField(replay, 'burstSteps')),
        },
        overVsyncCount: overVsync.length,
        overVsyncPct: +((overVsync.length / slice.length) * 100).toFixed(1),
        slowTickDominantPhase: dominantPhase,
      };
    };
  }
  const RB_SKIP_RDP_DURING_REPLAY = (() => {
    try {
      const raw = _urlParams.get('replaySkipRdp') ?? localStorage.getItem('kn-replay-skip-rdp');
      if (raw === '0') return false;
      if (raw === '1') return true;
    } catch (_) {}
    // Defaulted OFF. The full-headless flag (RB_FULL_HEADLESS_DURING_REPLAY)
    // already suspends presentation (libretro_swap_buffer, video_cb) so the
    // canvas stays frozen on the last drawn frame during replay — that's
    // all we actually need to hide the rewind. GLSM bind/unbind itself
    // keeps running during replay (#43 — GLideN64 still issues real GL
    // calls during replay regardless of headless, and skipping the GLSM
    // bracket around them let real GL state and glsm's shadow cache drift
    // apart, corrupting frames near rollback catch-up). The rdp-skip layer
    // additionally short-circuits
    // GLideN64 draw calls (drawTriangles / drawScreenSpaceTriangle /
    // drawDMATriangles), which leaves CPU-side draw bookkeeping
    // half-updated relative to the GPU. When the flag flips off after
    // replay, the renderer has to reconcile the stale state on the
    // first post-replay paint — measurable perf hit on rollback exit
    // for no visual benefit (presentation is already suspended by
    // headless). Opt back in via ?replaySkipRdp=1 if you specifically
    // want to test that path; the demo's old default of `true` was
    // along for the ride from a previous tuning iteration.
    return false;
  })();
  // Headless-during-replay: with the flag ON, kn_set_headless suspends
  // presentation (libretro_swap_buffer + video_cb) during replay, so the
  // canvas stays frozen on the last drawn frame for the duration of the
  // replay loop (~50ms typical). GLSM bind/unbind keeps running during
  // replay either way — see #43 — since GLideN64 issues real GL calls on
  // every replay frame and the bracket must stay wrapped around them.
  //
  // Briefly tried flipping default OFF (commit 74dc9e8) to let replay
  // frames paint as scrub motion. User reported BOTH parallel and
  // deferred Mode 2 froze at match start with that flip — the per-step
  // paint cost (1-2ms) added to per-step burst time pushed bursts over
  // vsync, forcing the adaptive sizer to drop burst to 1. burst=1 with
  // depth=4 = 4 rAFs = ~67ms wall-clock per rollback (vs 33ms at
  // burst=2). Match-start has many cascading rollbacks → compounds into
  // a visible match-start freeze.
  //
  // Reverted to default ON. The "static held frame" perception is the
  // lesser evil compared to multi-rAF burst stretching at high rollback
  // frequency. Restore the scrub-motion path with ?fullHeadless=0 if
  // you want to A/B perception.
  const RB_FULL_HEADLESS_DURING_REPLAY = (() => {
    try {
      const raw = _urlParams.get('fullHeadless') ?? localStorage.getItem('kn-full-headless');
      if (raw === '1') return true;
      if (raw === '0') return false;
    } catch (_) {}
    return true;
  })();
  // Defaulted ON. Short-circuits aiLenChanged() in the WASM core during
  // replay frames — skips the sinc resampler (native FP) and the
  // audio_batch_cb Asyncify yield to JS. RSP audio HLE still runs and
  // the AI controller's internal state evolves identically (per
  // build/patches/audio-backend-skip-output.patch), so determinism is
  // preserved.
  //
  // Why default ON: replayed audio is bit-identical to the forward-pass
  // audio that was already captured into the netplay FIFO during the
  // initial tick. Re-running the resampler + JS callback during replay
  // re-produces samples we already have — a strict waste of cycles AND
  // a risk of double-writes into the kn_audio_buffer FIFO. Skipping is
  // both a perf win (less work per replay step → smaller Mode 1 freeze)
  // and a correctness win (no duplicate audio capture).
  //
  // Opt out via ?replaySkipAudio=0 if a regression is suspected.
  const RB_SKIP_AUDIO_OUTPUT_DURING_REPLAY = (() => {
    try {
      const raw = _urlParams.get('replaySkipAudio') ?? localStorage.getItem('kn-replay-skip-audio');
      if (raw === '0') return false;
      if (raw === '1') return true;
    } catch (_) {}
    return true;
  })();
  // True rollback netcode: apply LOCAL input at the current frame for instant
  // input feel; predict + apply REMOTE inputs at applyFrame as before.
  // Without this flag, all slots (including local) are applied at applyFrame —
  // "lockstep with rollback recovery" — and local input feels like RTT-scaled
  // lockstep delay instead of real rollback netcode.
  // Both peers must agree (kn_get_true_rollback_capability + RB_TRUE_ROLLBACK)
  // before rollback can start; mismatch falls back to legacy behavior.
  // Deepest rollback the C engine performs; must equal
  // KN_MAX_VISIBLE_ROLLBACK_DEPTH in build/kn_rollback/kn_rollback.c.
  // Mispredictions deeper than this are skipped there, so the tick loop
  // stalls before predicting that far ahead (see the prediction window).
  const KN_MAX_VISIBLE_ROLLBACK_DEPTH = 7;
  const RB_TRUE_ROLLBACK = (() => {
    try {
      const raw = _urlParams.get('trueRollback') ?? localStorage.getItem('kn-true-rollback');
      if (raw === '0') return false;
      if (raw === '1') return true;
    } catch (_) {}
    return true;
  })();
  // RB-INPUT-STALL threshold: how far ahead of a peer's last input the C
  // engine can run before its rollback budget is exhausted. Defined once.
  const _rbInputStallThreshold = () =>
    RB_TRUE_ROLLBACK ? DELAY_FRAMES + KN_MAX_VISIBLE_ROLLBACK_DEPTH + 1 : DELAY_FRAMES + 4;
  const RB_ROLLBACK_STATE_BACKEND = (() => {
    try {
      const raw = _urlParams.get('rollbackStateBackend') ?? localStorage.getItem('kn-rollback-state-backend');
      if (raw === 'split-rdram' || raw === 'splitRdram' || raw === '1') return 'split-rdram';
      if (raw === 'retro' || raw === 'retro_serialize' || raw === '0') return 'retro';
    } catch (_) {}
    return 'split-rdram';
  })();
  const RB_VISUAL_FADE_DURING_REPLAY = (() => {
    try {
      const raw = _urlParams.get('replayVisualFadeDuring') ?? localStorage.getItem('kn-replay-visual-fade-during');
      if (raw === '1') return true;
      if (raw === '0') return false;
    } catch (_) {}
    return false;
  })();
  // Cross-fade on hide for the opt-in visual-freeze overlay. The
  // freeze itself now defaults off because play testing showed the
  // raw replay path feels better than a static snapshot pause.
  const RB_VISUAL_FADE_MS = (() => {
    try {
      const raw = _urlParams.get('replayVisualFadeMs') ?? localStorage.getItem('kn-replay-visual-fade-ms');
      const parsed = raw === null ? 24 : parseInt(raw, 10);
      if (!Number.isFinite(parsed)) return 24;
      return Math.max(0, Math.min(160, parsed));
    } catch (_) {
      return 24;
    }
  })();
  const _rbVisualFreezeEnabled = (() => {
    try {
      const raw = _urlParams.get('replayVisualFreeze') ?? localStorage.getItem('kn-replay-visual-freeze');
      if (raw === '1') return true;
      if (raw === '0') return false;
    } catch (_) {}
    return false;
  })();
  // Tail fade — start fading the freeze overlay out a few ms BEFORE
  // replay completes so by the time the live canvas catches up there
  // is already a partial blend instead of an abrupt cut. Triggered
  // late enough in the replay window that the live canvas is already
  // close to its post-replay state, so the fade overlap reads as
  // motion blur rather than the "scrub" artifact that fading from
  // the start produces. 0 = disabled.
  const RB_REPLAY_TAIL_FADE_MS = (() => {
    try {
      const raw = _urlParams.get('replayTailFadeMs') ?? localStorage.getItem('kn-replay-tail-fade-ms');
      const parsed = raw === null ? 8 : parseInt(raw, 10);
      if (!Number.isFinite(parsed)) return 8;
      return Math.max(0, Math.min(40, parsed));
    } catch (_) {
      return 8;
    }
  })();
  // Minimum rollback depth before the snapshot-freeze fallback fires.
  // Default 3 — depth 1-2 rollbacks (≤32 ms scrub at 60 Hz) read as a
  // tiny stutter and the freeze overlay actively makes them feel
  // longer. Set to 0 to freeze every rollback (legacy behavior).
  const RB_VISUAL_FREEZE_MIN_DEPTH = (() => {
    try {
      const raw =
        _urlParams.get('replayVisualFreezeMinDepth') ?? localStorage.getItem('kn-replay-visual-freeze-min-depth');
      const parsed = raw === null ? 3 : parseInt(raw, 10);
      if (!Number.isFinite(parsed)) return 3;
      return Math.max(0, Math.min(8, parsed));
    } catch (_) {
      return 3;
    }
  })();
  let _hudRollbackEvents = 0; // monotonic counter
  let _hudRollbackDepthSamples = []; // rolling window of replay depths
  let _hudEventTimestamps = []; // timestamps for events-per-second window
  const HUD_DEPTH_WINDOW = 60;
  const HUD_EVENT_WINDOW_MS = 5000;
  let rb_numPlayers = 2; // set during C-rollback init
  let _rbRollbackMax = 12; // set during C-rollback init (ring buffer depth)
  let _rbInitFrame = -1; // frame at which C-rollback was initialized (convergence guard)
  // slot -> first input frame not settled by a resync. A state for frame F
  // already holds the effect of every input keyed before F - delay, so no
  // page waits for one of those afterwards. See _settleInputsAtResync and
  // specs/resync_inputs.qnt.
  let _inputSettledBefore = {};
  // Per peer slot, for asking a peer to send an input again while waiting
  // for it (_askForMissingInputs; specs/resync_inputs.qnt ASK_FOR_MISSING):
  // the newest frame of its inputs this page dropped as too far ahead of
  // its own (INPUT-OOR), so it knows the peer has made it; and when it last
  // asked for each frame. Cleared with the peer's other input state
  // (resetPeerState, I2) and with every input timeline.
  let _inputDroppedAheadUpTo = {};
  // After a reconnect reset (resetPeerState 'reconnect') and a roster that
  // admits a player again, that peer's inputs are waited for until one real
  // input at or above the floor is taken in (specs/reconnect_inputs.qnt,
  // WAIT_FIRST_INPUT). A reset that empties the C slot leaves it inactive: a
  // frame run on that peer's missing input would record no prediction, and
  // nothing would correct it when the input came. A reconnect keeps the C
  // slot (_resetCoreSlot) and the wait is kept with it: the frame-ahead
  // stall is measured from the frame last heard, which the reset forgets.
  let _awaitFirstInputAfterReset = {};
  // A kept native slot must wait even when its transport entry is absent.
  // Start on the first stall, not during an unrelated paused state; keep
  // that wall-clock start across successive transport resets.
  const _keptSlotFirstInputAt = new Map();
  let _predictedKnownCount = 0;
  // RESEND log lines per peer slot: at most one a second, with the count.
  let _resendLog = {};
  // The frame before which each guest said it has applied a state the host
  // sent (its `inputs-settled:`): the answer to an escalation push
  // (specs/ask_escalation.qnt). Not _inputSettledBefore, which the host
  // raises itself once it has handed a state over.
  let _inputSettledAckBefore = {};
  // Players this page dropped (hardDisconnectPeer) in the running match, by
  // id: the mesh health check does not add them back; they come back only
  // as late joiners (specs/drop_is_final.qnt).
  let _droppedThisMatch = new Set();
  // This page was dropped by the host and is joining again late.
  let _droppedByHost = false;
  // INPUT-OOR is logged at most once a second per slot, with how many were
  // dropped since the last line: a peer far behind sends every frame, and a
  // line each filled the sync log's ring and evicted everything before it.
  const INPUT_OOR_LOG_EVERY_MS = 1000;
  let _inputOorLog = {}; // slot -> { at, dropped }
  let _inputAskedAt = {};
  // An ask for a missing input never answered ends in a resync
  // (specs/ask_escalation.qnt; KNCore.resyncRequest.overdueAskStep): per
  // slot, the oldest frame asked for, how often and since when, and the
  // host's push for it and its deadline (pushDeadlineStep). Per-peer state:
  // resetPeerState drops it (I2).
  const INPUT_ASK_OVERDUE_ASKS = 3;
  const INPUT_ASK_OVERDUE_MS = 1500;
  const OVERDUE_PUSH_TIMEOUT_MS = 5000;
  const OVERDUE_MAX_PUSHES = 3;
  // A push not handed over is let go when its own guest's chain has not moved
  // for this long: no transfer to that guest started, ended or had a chunk
  // accepted (specs/escalation_push.qnt, LET_GO "progress", CLOCK "chain").
  // Longer than a transfer's own stall limit (SYNC_SEND_STALL_MS), so a queue
  // ahead of the push always moves in time, and its own transfer always ends
  // by itself first; only one that went silent reaches it (I1). Before the
  // push reaches its chain (capture and compression, local work) the same
  // limit runs from its start.
  const OVERDUE_PUSH_QUIET_MS = 20000;
  let _inputAskOverdue = {}; // slot -> { frame, asks, firstAt }
  // Recovery state is owned by the typed XState manager. These are adapters
  // for engine events, not a second flag-based lifecycle.
  const _recovery = window.KNCore.recovery.createRecoveryManager(
    {
      timeoutMs: OVERDUE_PUSH_TIMEOUT_MS,
      quietMs: OVERDUE_PUSH_QUIET_MS,
      maxPushes: OVERDUE_MAX_PUSHES,
    },
    (notice) => _handleRecoveryCommand(notice),
  );
  const _recoveryTransfers = window.KNCore.recovery.createRecoveryTransferPool();
  // sid -> when that guest's chain of state transfers last moved (a transfer
  // started, ended or had a chunk accepted): the progress an escalation push
  // waiting on it is judged by. Per-peer state: resetPeerState drops it.
  let _syncChainMovedAt = {};
  // Per peer slot, the frames of the switch to the reliable input channel's
  // resend not sent yet: {from, upTo, ack} (_switchInputsToReliable). Cleared
  // with the peer's other input state (resetPeerState, I2) and with every
  // input timeline.
  let _resendAtSwitch = {};
  // Host roster input ownership. A late generation cannot supply input IDs
  // before the host's admission frame, even on an established page behind it.
  let _lastInputRoster = null;
  let _lastInputRosterFrame = -1;
  const _lateJoinInputWindows = new Map();
  // A removed player's input is cut by frame while the match is on the
  // scheduled roster rule (web/src/removed-input.ts, specs/removed_input.qnt):
  // neutral from the host's roster frame on every page, the host's inputs
  // below it. Guest: the host's `roster-cut:` messages heard for the roster
  // that follows, by slot. Host: the ones it sent with its last roster, for
  // the resend to a channel that opens. A page that ran frames with other
  // inputs runs again from the first one (_cutRerun, serviced in tick()).
  const _heardRosterCuts = new Map();
  let _lastRosterCuts = [];
  let _cutRerun = null; // {from, at}: run again from frame `from`
  // Host: slots hardDisconnectPeer left for the roster broadcast that follows
  // to cut (or, on the immediate rule, to empty).
  const _coreSlotsKeptForCut = new Set();
  const _clearLateJoinInputRoster = () => {
    _lastInputRoster = null;
    _lastInputRosterFrame = -1;
    _lateJoinInputWindows.clear();
    _heardRosterCuts.clear();
    _lastRosterCuts = [];
    _cutRerun = null;
    _coreSlotsKeptForCut.clear();
  };
  const _recordHostInputRoster = (frame, slots) => {
    if (!Number.isSafeInteger(frame) || frame < 0 || frame < _lastInputRosterFrame) return false;
    const roster = new Set(slots);
    for (let slot = 0; slot < 4; slot++) {
      if (!roster.has(slot) && (!_lastInputRoster || _lastInputRoster.has(slot))) {
        // `cut`: the tag the cut by frame starts at, once _cutRemovedInput
        // has written it (-1: the slot reads neutral by being emptied, the
        // immediate rule).
        _lateJoinInputWindows.set(slot, { absentSince: frame, first: null, connected: false, primed: false, cut: -1 });
      } else if (roster.has(slot) && _lastInputRoster && !_lastInputRoster.has(slot)) {
        const record = _lateJoinInputWindows.get(slot);
        if (record) {
          record.first = frame;
          _syncLog(`LATE-JOIN-INPUT-FLOOR slot=${slot} first=${frame} absentSince=${record.absentSince}`);
        }
      }
    }
    _lastInputRoster = roster;
    _lastInputRosterFrame = frame;
    return true;
  };
  // While a cut governs the slot no input of it is taken in; once admitted
  // again, none before its floor (KNCore.removedInput.admissionFloor).
  const _admissionInputFloor = (slot) => {
    const record = _lateJoinInputWindows.get(slot);
    if (!record) return 0;
    return window.KNCore.removedInput.admissionFloor(record.first ?? -1, record.cut ?? -1);
  };
  // The slot's input is the cut's (written into the C ring): nothing may
  // empty its ring until the player is admitted again.
  const _cutGoverns = (slot) => {
    const record = _lateJoinInputWindows.get(slot);
    return !!record && record.first === null && (record.cut ?? -1) >= 0;
  };
  const _waitingForHostAdmission = (slot) => _lateJoinInputWindows.get(slot)?.first === null;
  const _observeLateJoinDcOpen = (slot) => {
    const record = _lateJoinInputWindows.get(slot);
    if (!record || (record.first !== null && record.connected)) return false;
    record.connected = true;
    return true;
  };
  const _primeLateJoinInactiveInput = (mod, slot) => {
    const record = _lateJoinInputWindows.get(slot);
    if (!record || record.first === null || record.primed || slot === _playerSlot) return;
    record.primed = true;
    const lookback = _rbRollbackMax + DELAY_FRAMES;
    if (_frameNum - lookback >= record.first) return;
    const start = Math.max(record.absentSince, record.first - lookback);
    // Without an explicit value the existing C core can predict backward
    // from the first rejoined input. Only prime IDs for an absent slot.
    for (let id = start; id < record.first; id++) {
      // Still observe a correction to a state already sent. Unlike a live
      // input, this does not clear the first-input wait or escalate a miss.
      _feedWatchedFrame(mod, slot, id, () => mod._kn_feed_input(slot, id, 0, 0, 0, 0, 0));
    }
    if (start < record.first) _syncLog(`LATE-JOIN-INACTIVE-INPUT slot=${slot} frames=${start}..${record.first - 1}`);
  };
  // The oldest input from `slot` that can still be missing: nothing before
  // the rollback init or the last resync is waited for.
  const _inputFloor = (slot) =>
    Math.max(0, _rbInitFrame - DELAY_FRAMES, _inputSettledBefore[slot] ?? 0, _admissionInputFloor(slot));
  // Test only (tests/rb-two-player.mjs PAST_WINDOW_FORCED): the edge stall
  // lets this one frame through, so a held input arrives past the rollback
  // window and INPUT-PAST-WINDOW-MISMATCH, which that stall guards in normal
  // play, is reached. Never set outside the harness.
  const _testRunPastEdgeFrame = () => window.__test_runPastEdgeFor ?? -1;
  // After a reconnect reset: no input of that peer at or above the floor
  // has been taken in yet (one that has will be fed before the frame runs).
  const _awaitingFirstInput = (slot) => {
    const floor = _inputFloor(slot);
    if (_keptSlotFirstInputAt.has(slot)) {
      // Only an admitted live input queued for C can release this wait;
      // backfill or a locally seeded neutral is not a fresh peer input.
      return !_pendingCInputs.some((input) => !input.seeded && input.slot === slot && input.frame >= floor);
    }
    if (!_awaitFirstInputAfterReset[slot]) return false;
    for (const key of Object.keys(_remoteInputs[slot] || {})) if (+key >= floor) return false;
    return true;
  };
  // The frame about to run, checked apart from the stall's decision: it must
  // not finalize a frame on a prediction of an input the peer is known to
  // have made (at the window's edge), nor predict one C will not record
  // (after a reconnect reset). Each is a split nothing corrects; every
  // two-player run fails on one (PREDICTED-KNOWN). A phantom is predicted by
  // design until it is heard from (PEER-RECOVERED, then a resync).
  const _checkPredictedKnown = (peers, applyFrame) => {
    const windowEdge = _frameNum - DELAY_FRAMES - KN_MAX_VISIBLE_ROLLBACK_DEPTH;
    if (windowEdge === _testRunPastEdgeFrame()) return;
    for (const p of peers) {
      if (_peerPhantom[p.slot]) continue;
      const floor = _inputFloor(p.slot);
      const peerHas = Math.max(_lastRemoteFramePerSlot[p.slot] ?? -1, _inputDroppedAheadUpTo[p.slot] ?? -1);
      let why = '';
      if (
        applyFrame >= floor &&
        (_keptSlotFirstInputAt.has(p.slot) || !_remoteInputs[p.slot]?.[applyFrame]) &&
        _awaitingFirstInput(p.slot)
      )
        why = 'first-input';
      else if (RB_TRUE_ROLLBACK && windowEdge >= floor && windowEdge <= peerHas && !_remoteInputs[p.slot]?.[windowEdge])
        why = 'edge';
      if (!why) continue;
      _predictedKnownCount++;
      _syncLog(
        `PREDICTED-KNOWN f=${_frameNum} slot=${p.slot} apply=${applyFrame} edge=${windowEdge} ` +
          `peerHas=${peerHas} floor=${floor} why=${why}`,
      );
    }
  };
  const _settleInputsBefore = (slot, frame) => {
    _inputSettledBefore[slot] = Math.max(_inputSettledBefore[slot] ?? 0, frame - DELAY_FRAMES);
  };
  let _rbConvergedLogged = false; // one-shot log when convergence window ends
  let _rbStallLogged = 0; // frame at which last RB-INPUT-STALL was logged (rate limit)
  let _rbInputPtr = 0; // WASM heap pointer for kn_get_input output (5 × int32)
  let _rbRegionsBufPtr = 0; // WASM heap pointer for state region hashes (32 × uint32)
  let _rbTaintBufPtr = 0; // WASM heap pointer for taint bitmap (128 × uint8)
  let _rbFatalBuf = 0; // RF7 (R3): WASM heap pointer for kn_get_fatal_stale out params (3 × int32)
  // Guests use reliable input until the host announces its send policy.
  let _rbTransport = 'reliable';
  // Both channel receive handlers accept at most 256 bytes. Each history record
  // adds four words to the six-word header (24 + 14 * 16 = 248 bytes).
  const RB_INPUT_HISTORY_MAX = 14;
  const _sendInputTransport = (dc, mode) => {
    // Older guests ignore 'dual'. The ordered prefix also moves them off a
    // previous unreliable override and replays their unacknowledged inputs.
    if (mode === 'dual') dc.send('rb-transport:reliable');
    dc.send(`rb-transport:${mode}`);
  };
  // T4: transport stats — periodic flush counts packets and dedup rate.
  let _rbTransportPacketsSent = 0;
  let _rbTransportDupsRecv = 0;
  // DC health monitor: detect stuck unreliable SCTP streams and fall
  // back to the reliable primary DC. iOS Safari's usrsctp silently
  // stops delivering on unordered streams — and the bug is at the
  // association level, so DC rotation doesn't help. Immediate fallback
  // to the reliable DC keeps inputs flowing; the inputs the peer had not
  // acked go out again on it at the switch (_switchInputsToReliable).
  const _dcBufferStaleStreak = {}; // sid -> consecutive frames above threshold
  const DC_BUFFER_THRESHOLD = 2048; // bytes — ~100 input packets
  const DC_BUFFER_STALE_FRAMES = 10; // consecutive frames before fallback
  const DC_ACK_STALE_MS = 500; // ms without ack advance before fallback
  // The same frame's input goes out again at most this often: once a 60 Hz
  // slot on the unreliable channel, every 100 ms on the reliable one.
  const INPUT_RESEND_EVERY_MS = 16;
  const INPUT_RESEND_RELIABLE_MS = 100;
  // JS-side input queue: WebRTC callbacks push here instead of calling
  // kn_feed_input directly. The queue is drained at the start of each
  // tick (before kn_pre_tick) so the C engine sees a consistent input
  // snapshot per frame — no race between async DC delivery and sync tick.
  const _pendingCInputs = []; // {slot, frame, buttons, lx, ly, cx, cy}
  // Module-scope sort comparator so the per-tick in-place sort doesn't
  // allocate a fresh closure each call. (frame, slot) ascending so
  // duplicates land adjacent and frames feed monotonically.
  const _pendingCInputsSortFn = (a, b) => a.frame - b.frame || a.slot - b.slot;
  const RDRAM_TAINT_BLOCKS = 128;
  const _clearPendingCInputs = (reason) => {
    if (_pendingCInputs.length === 0) return;
    const count = _pendingCInputs.length;
    _pendingCInputs.length = 0;
    if (typeof _syncLog === 'function') _syncLog(`C-INPUT-DRAIN reason=${reason} count=${count}`);
  };
  // Feed queued remote inputs to the C engine. WebRTC callbacks push to
  // _pendingCInputs instead of calling kn_feed_input directly; feeding at a
  // tick boundary, before kn_pre_tick, gives C a consistent input snapshot
  // per frame (no race between async DC delivery and the prediction/serialize
  // logic inside kn_pre_tick). Sorted in place by (frame, slot) so frames feed
  // monotonically and duplicates land adjacent (last write wins in C's
  // slot:frame store), without allocating per tick at 60 Hz.
  const _drainPendingCInputs = (tickMod, training = null) => {
    if (_pendingCInputs.length === 0 || !tickMod._kn_feed_input) return;
    if (_pendingCInputs.length > 1) _pendingCInputs.sort(_pendingCInputsSortFn);
    let settledSkipped = 0;
    for (let i = 0; i < _pendingCInputs.length; i++) {
      const qi = _pendingCInputs[i];
      // An input from before a resync's settled point is not the engine's to
      // judge: the state that resync carries holds what was applied for it.
      // Fed, a returning peer's backlog would be compared with what this page
      // predicted while it ran alone, dozens of frames too deep to roll back,
      // and counted as failed rollbacks the resync is about to make moot.
      if (qi.frame < Math.max(_inputSettledBefore[qi.slot] ?? 0, _admissionInputFloor(qi.slot))) {
        settledSkipped++;
        continue;
      }
      _primeLateJoinInactiveInput(tickMod, qi.slot);
      _feedWatched(tickMod, qi.slot, qi.frame, () =>
        tickMod._kn_feed_input(qi.slot, qi.frame, qi.buttons, qi.lx, qi.ly, qi.cx, qi.cy),
      );
      _recordHostReconnectReceipt(qi);
      if (!qi.seeded) {
        training?.feed(qi.slot, qi.frame);
        if (_keptSlotFirstInputAt.has(qi.slot) && qi.frame >= _inputFloor(qi.slot))
          _keptSlotFirstInputAt.delete(qi.slot);
      }
    }
    _pendingCInputs.length = 0;
    if (settledSkipped > 0) _syncLog(`C-INPUT-SETTLED-SKIP f=${_frameNum} count=${settledSkipped}`);
  };
  const _formatInputBrief = (input) =>
    input ? `${input.buttons || 0}/${input.lx || 0}/${input.ly || 0}/${input.cx || 0}/${input.cy || 0}` : '0/0/0/0/0';
  const _resetStrictMenuResends = () => {
    _strictMenuResendState = {};
  };
  const _requestStrictMenuResends = (inputPeers, missingSlots, applyFrame, nowMs, source) => {
    const sentSlots = [];
    for (const slot of missingSlots) {
      const resendKey = `${source}:${slot}:${applyFrame}`;
      const prev = _strictMenuResendState[slot];
      if (prev?.key === resendKey && nowMs - prev.lastAt < RESEND_TIMEOUT_MS) continue;

      const peer = inputPeers.find((p) => p.slot === slot);
      try {
        peer?.dc?.send(`resend:${applyFrame}`);
      } catch (_) {}
      _strictMenuResendState[slot] = { key: resendKey, lastAt: nowMs };
      sentSlots.push(slot);
    }
    return sentSlots;
  };
  const _findRollbackVisualCanvas = () => {
    const visibleCanvas = (canvas) => {
      if (!canvas || canvas.id === 'kn-rollback-visual-freeze') {
        return false;
      }
      const rect = canvas.getBoundingClientRect?.();
      return !!rect && rect.width > 1 && rect.height > 1;
    };
    const inGame = document.getElementById('game')?.querySelectorAll?.('canvas') || [];
    for (const canvas of inGame) {
      if (visibleCanvas(canvas)) return canvas;
    }
    const canvases = document.querySelectorAll?.('canvas') || [];
    for (const canvas of canvases) {
      if (visibleCanvas(canvas)) return canvas;
    }
    return null;
  };

  const _snapshotLooksBlack = (ctx, width, height) => {
    if (!ctx || width <= 0 || height <= 0) return true;
    try {
      const sample = ctx.getImageData(0, 0, width, height).data;
      let bright = 0;
      let total = 0;
      const stride = Math.max(4, Math.floor(sample.length / 256) & ~3);
      for (let i = 0; i < sample.length; i += stride) {
        const r = sample[i] || 0;
        const g = sample[i + 1] || 0;
        const b = sample[i + 2] || 0;
        if (r + g + b > 24) bright++;
        total++;
      }
      return total > 0 && bright / total < 0.02;
    } catch (_) {
      return false;
    }
  };

  const _sourceLooksBlack = (source) => {
    if (!source) return true;
    try {
      if (!_rbVisualProbeCanvas) {
        _rbVisualProbeCanvas = document.createElement('canvas');
        _rbVisualProbeCanvas.width = 32;
        _rbVisualProbeCanvas.height = 18;
        _rbVisualProbeCtx = _rbVisualProbeCanvas.getContext('2d', { willReadFrequently: true });
      }
      if (!_rbVisualProbeCtx) return false;
      _rbVisualProbeCtx.clearRect(0, 0, _rbVisualProbeCanvas.width, _rbVisualProbeCanvas.height);
      _rbVisualProbeCtx.drawImage(source, 0, 0, _rbVisualProbeCanvas.width, _rbVisualProbeCanvas.height);
      return _snapshotLooksBlack(_rbVisualProbeCtx, _rbVisualProbeCanvas.width, _rbVisualProbeCanvas.height);
    } catch (_) {
      return false;
    }
  };

  const _captureRollbackVisualSnapshot = () => {
    if (!_rbVisualFreezeEnabled || _rbVisualFreezeActive) return false;
    const source = _findRollbackVisualCanvas();
    const rect = source?.getBoundingClientRect?.();
    if (!source || !rect || rect.width <= 1 || rect.height <= 1) return false;
    if (_sourceLooksBlack(source)) return false;
    try {
      const scale = Math.max(1, Math.min(3, window.devicePixelRatio || 1));
      const width = Math.max(1, source.width || Math.round(rect.width * scale));
      const height = Math.max(1, source.height || Math.round(rect.height * scale));
      if (!_rbVisualCandidateCanvas) {
        _rbVisualCandidateCanvas = document.createElement('canvas');
        _rbVisualCandidateCtx = _rbVisualCandidateCanvas.getContext('2d', { willReadFrequently: true });
      }
      const candidate = _rbVisualCandidateCanvas;
      if (candidate.width !== width) candidate.width = width;
      if (candidate.height !== height) candidate.height = height;
      if (!_rbVisualCandidateCtx) _rbVisualCandidateCtx = candidate.getContext('2d', { willReadFrequently: true });
      if (!_rbVisualCandidateCtx) return false;
      _rbVisualCandidateCtx.imageSmoothingEnabled = false;
      _rbVisualCandidateCtx.clearRect(0, 0, width, height);
      _rbVisualCandidateCtx.drawImage(source, 0, 0, width, height);
      const oldCanvas = _rbVisualSnapshotCanvas;
      const oldCtx = _rbVisualSnapshotCtx;
      _rbVisualSnapshotCanvas = _rbVisualCandidateCanvas;
      _rbVisualSnapshotCtx = _rbVisualCandidateCtx;
      _rbVisualCandidateCanvas = oldCanvas;
      _rbVisualCandidateCtx = oldCtx;
      _rbVisualSnapshotFrame = _frameNum;
      return true;
    } catch (_) {
      return false;
    }
  };

  const _showRollbackVisualFreeze = (depth = 0) => {
    if (_rbVisualFreezeActive) return true;
    if (!_rbVisualFreezeEnabled) return false;
    // Skip freeze for shallow rollbacks. depth ≤ 2 = at most ~32 ms
    // of replay scrub at 60 Hz, which reads as a tiny stutter rather
    // than a freeze; showing the snapshot for that long actually adds
    // a more noticeable pause than just letting the live canvas show
    // the replay frames. Only mask depth ≥ 3 where the discontinuity
    // becomes visible. Reports as a "skip" so the no-op caller can
    // still see something happened (currently it just returns false
    // and the C engine continues; no fallback nudge fires for these).
    if (RB_VISUAL_FREEZE_MIN_DEPTH > 0 && depth < RB_VISUAL_FREEZE_MIN_DEPTH) {
      return false;
    }
    const source = _findRollbackVisualCanvas();
    const rect = source?.getBoundingClientRect?.();
    if (!source || !rect || rect.width <= 1 || rect.height <= 1) return false;
    const snapshotAge = _rbVisualSnapshotFrame >= 0 ? Math.abs(_frameNum - _rbVisualSnapshotFrame) : Infinity;
    if (!_rbVisualSnapshotCanvas || snapshotAge > RB_VISUAL_SNAPSHOT_MAX_AGE_FRAMES) {
      if (!_captureRollbackVisualSnapshot()) return false;
    }
    try {
      if (!_rbVisualFreezeOverlay) {
        const overlay = document.createElement('canvas');
        overlay.id = 'kn-rollback-visual-freeze';
        overlay.setAttribute('aria-hidden', 'true');
        overlay.style.cssText = [
          'position:fixed',
          'display:none',
          'pointer-events:none',
          'z-index:54',
          'margin:0',
          'padding:0',
          'border:0',
          'background:transparent',
          'image-rendering:pixelated',
          'image-rendering:crisp-edges',
          'will-change:opacity,transform',
          'contain:strict',
        ].join(';');
        _rbVisualFreezeOverlay = overlay;
        _rbVisualFreezeCtx = overlay.getContext('2d');
        if (_rbVisualFreezeCtx) _rbVisualFreezeCtx.imageSmoothingEnabled = false;
      }
      const overlay = _rbVisualFreezeOverlay;
      const root = document.fullscreenElement || document.body || document.documentElement;
      if (overlay.parentNode !== root) root.appendChild(overlay);
      const width = Math.max(1, _rbVisualSnapshotCanvas.width);
      const height = Math.max(1, _rbVisualSnapshotCanvas.height);
      if (overlay.width !== width) overlay.width = width;
      if (overlay.height !== height) overlay.height = height;
      if (!_rbVisualFreezeCtx) _rbVisualFreezeCtx = overlay.getContext('2d');
      if (!_rbVisualFreezeCtx) return false;
      _rbVisualFreezeCtx.imageSmoothingEnabled = false;
      _rbVisualFreezeCtx.clearRect(0, 0, width, height);
      _rbVisualFreezeCtx.drawImage(_rbVisualSnapshotCanvas, 0, 0, width, height);
      overlay.style.left = `${Math.round(rect.left)}px`;
      overlay.style.top = `${Math.round(rect.top)}px`;
      overlay.style.width = `${Math.round(rect.width)}px`;
      overlay.style.height = `${Math.round(rect.height)}px`;
      if (_rbVisualFreezeHideTimer) {
        clearTimeout(_rbVisualFreezeHideTimer);
        _rbVisualFreezeHideTimer = 0;
      }
      overlay.style.transition = 'none';
      overlay.style.opacity = '1';
      overlay.style.transform = 'none';
      overlay.style.transformOrigin = '50% 50%';
      overlay.style.display = 'block';
      overlay.dataset.depth = String(depth);
      const serial = ++_rbVisualFreezeSerial;
      overlay.dataset.serial = String(serial);
      _rbVisualFreezeActive = true;
      if (RB_VISUAL_FADE_DURING_REPLAY && RB_VISUAL_FADE_MS > 0) {
        const replayFadeMs = Math.max(45, Math.min(140, Math.max(RB_VISUAL_FADE_MS, depth * 14)));
        const raf = window.APISandbox?.nativeRAF || window.requestAnimationFrame || ((cb) => setTimeout(cb, 0));
        raf(() => {
          if (
            !_rbVisualFreezeActive ||
            _rbVisualFreezeOverlay !== overlay ||
            overlay.dataset.serial !== String(serial)
          ) {
            return;
          }
          overlay.style.transition = `opacity ${replayFadeMs}ms linear`;
          overlay.style.opacity = '0';
        });
      }
      // Tail fade: start fading the overlay out near the end of the
      // estimated replay window. With burst=N the engine consumes at
      // most N replay frames per JS tick (one per rAF), so wall-clock
      // duration is `ceil(depth / burst) * 16.67 ms` regardless of how
      // fast the sim itself is — the rAF cadence is the floor. The
      // tail fade kicks in RB_REPLAY_TAIL_FADE_MS before the projected
      // end so the cross-over with the live canvas (now near its post-
      // replay state) reads as motion blur rather than a hard cut. If
      // replay takes longer than expected, the fade still completes
      // in time; if shorter, _hideRollbackVisualFreeze catches it and
      // finalizes. The previous estimate (depth * 5) was correct only
      // for the burst-of-many path that was retired in 5504158; under
      // burst=1 it fired the fade ~3× too early, exposing the live
      // canvas mid-replay before it had caught up to F.
      if (RB_REPLAY_TAIL_FADE_MS > 0 && !RB_VISUAL_FADE_DURING_REPLAY) {
        const burst = Math.max(1, _adaptiveReplayBurst() | 0);
        const ticks = Math.max(1, Math.ceil(depth / burst));
        const expectedReplayMs = Math.max(8, ticks * 16.67);
        const startFadeAtMs = Math.max(0, expectedReplayMs - RB_REPLAY_TAIL_FADE_MS);
        setTimeout(() => {
          if (
            !_rbVisualFreezeActive ||
            _rbVisualFreezeOverlay !== overlay ||
            overlay.dataset.serial !== String(serial)
          ) {
            return;
          }
          // Preserve any in-flight transform transition (motion or
          // micro-zoom) by appending the opacity transition rather
          // than overwriting.
          const existing = overlay.style.transition || '';
          overlay.style.transition =
            (existing && !existing.includes('opacity') ? `${existing}, ` : '') +
            `opacity ${RB_REPLAY_TAIL_FADE_MS}ms linear`;
          overlay.style.opacity = '0';
        }, startFadeAtMs);
      }
      return true;
    } catch (e) {
      _rbVisualFreezeFailures++;
      if (_rbVisualFreezeOverlay) _rbVisualFreezeOverlay.style.display = 'none';
      _rbVisualFreezeActive = false;
      if (_rbVisualFreezeFailures <= 3) {
        _syncLog(`VISUAL-FREEZE failed count=${_rbVisualFreezeFailures} ${e?.name || 'Error'}: ${e?.message || e}`);
      }
      return false;
    }
  };

  const _hideRollbackVisualFreeze = () => {
    _rbVisualFreezeActive = false;
    const overlay = _rbVisualFreezeOverlay;
    if (!overlay) return;
    if (_rbVisualFreezeHideTimer) clearTimeout(_rbVisualFreezeHideTimer);
    if (overlay.style.display === 'none' || RB_VISUAL_FADE_MS <= 0) {
      overlay.style.display = 'none';
      overlay.style.transition = 'none';
      overlay.style.opacity = '1';
      _rbVisualFreezeHideTimer = 0;
      return;
    }
    overlay.style.transition = `opacity ${RB_VISUAL_FADE_MS}ms ease-out`;
    overlay.style.opacity = '0';
    _rbVisualFreezeHideTimer = setTimeout(() => {
      if (overlay !== _rbVisualFreezeOverlay) return;
      overlay.style.display = 'none';
      overlay.style.transition = 'none';
      overlay.style.opacity = '1';
      _rbVisualFreezeHideTimer = 0;
    }, RB_VISUAL_FADE_MS + 20);
  };

  const _destroyRollbackVisualFreeze = () => {
    _hideRollbackVisualFreeze();
    if (_rbVisualFreezeHideTimer) {
      clearTimeout(_rbVisualFreezeHideTimer);
      _rbVisualFreezeHideTimer = 0;
    }
    if (_rbVisualFreezeOverlay?.parentNode) _rbVisualFreezeOverlay.parentNode.removeChild(_rbVisualFreezeOverlay);
    _rbVisualFreezeOverlay = null;
    _rbVisualFreezeCtx = null;
    _rbVisualSnapshotCanvas = null;
    _rbVisualSnapshotCtx = null;
    _rbVisualCandidateCanvas = null;
    _rbVisualCandidateCtx = null;
    _rbVisualProbeCanvas = null;
    _rbVisualProbeCtx = null;
    _rbVisualSnapshotFrame = -1;
  };

  // ── Freeze detection state ─────────────────────────────────────────
  // Lightweight per-frame sampling to detect when display, input, or
  // audio stop working — the "emulator froze" scenario where the tick
  // loop keeps running but the player sees/hears nothing.
  // MF6: Detection-only tick watchdog state. Logs TICK-STUCK with a
  // rich diagnostic snapshot when the frame counter has not advanced
  // for longer than the warn / error thresholds. Takes NO recovery
  // action — its sole purpose is to surface residual deadlocks we
  // have not yet found. If this fires in production, we have a new
  // bug to diagnose; the fix belongs in one of the MF categories,
  // not in the watchdog itself. See docs/netplay-invariants.md.
  let _tickStuckLastFrame = -1;
  let _tickStuckLastAdvanceAt = 0;
  let _tickStuckWarnFired = false;
  let _tickStuckErrorFired = false;
  // Module-scope flag toggled around stepOneFrame() so the watchdog
  // can distinguish "JS-level stall with no known flag set" from
  // "WASM call itself is frozen". If TICK-STUCK fires while this is
  // true, the emulator thread is blocked inside the WASM step and
  // we have a WASM-internal problem rather than a JS deadlock.
  let _wasmStepActive = false;
  const TICK_STUCK_WARN_MS = 2000;
  const TICK_STUCK_ERROR_MS = 5000;
  let _rbInputStallFrame = -1;
  const _rbInputStallAt = new Map();
  let _strictMenuResendState = {}; // slot -> { key, lastAt }
  // P4: last observed failed_rollbacks counter (logged only — see policy below).
  let _rbLastFailedRollbacks = 0;
  // Determinism diagnostics: last frame where peers' hashes matched, plus
  // bisect-on-mismatch state so we can narrow divergence to a single frame.
  let _rbLastGoodFrame = -1;
  let _rbBisectActive = false;
  let _rbBisectFramesRemaining = 0;
  // Cap bisect mode firings per match. Without this, a SUSTAINED divergence
  // (e.g., cycle-clock drift in cp0/event queue) re-arms bisect on every
  // mismatch detection, producing thousands of per-frame hash broadcasts.
  // The first 5 bisect cycles capture the data we need; further firings are
  // wasted CPU. Field test in match 768 fired bisect 1203× from one root
  // cause and ate the frame budget, contributing to user-perceived lag.
  const RB_BISECT_MAX_PER_MATCH = 5;
  let _rbBisectCount = 0;
  // Set when a replay finishes: the next tick logs RB-POST-RB, this page's
  // own hashes of the first frame after the replay. Local only: that frame
  // can still be rolled back, so it is not sent for comparison.
  let _rbPendingPostRollbackHash = false;
  // RB-CHECK (web/src/rb-check.ts, specs/rb_check.qnt): each page files the
  // gameplay hash of the frame one rollback window behind the newest, which
  // it can no longer roll back, sends it (`rb-final:`), and compares it with
  // each peer's value for that frame whichever arrives second. A lone value
  // is logged as UNCOMPARED after RB_CHECK_HISTORY_FRAMES.
  const RB_CHECK_HISTORY_FRAMES = 600;
  let _rbCheckBook = null;
  const _rbChecks = () => {
    if (!_rbCheckBook) _rbCheckBook = window.KNCore.rbCheck.createBook(RB_CHECK_HISTORY_FRAMES);
    return _rbCheckBook;
  };
  // Comparisons and expiries decided since the last normal tick, logged there.
  let _rbCheckOutcomes = [];
  // Peers (by slot) already logged as sending `rb-check:` (a page from
  // before rb-final: its hashes may be of frames still rolled back).
  const _rbLegacyCheckSlots = new Set();
  const _rbCheckClear = () => {
    _rbCheckBook?.clear();
    _rbCheckOutcomes = [];
    _rbLegacyCheckSlots.clear();
  };
  // RF6 Part A: AUDIO-DEATH diagnostics enrichment. Track the most recent
  // `C-REPLAY done` frame and how many kn_reset_audio() calls have fired
  // since then, so audio-empty / audio-silent log lines can report
  // rollback-correlation (Δ frames since rollback completed) and whether
  // the rollback path missed resetting audio. Pure diagnostics — no
  // behavior change.
  let _lastRollbackDoneFrame = null;
  let _resetAudioCallsSinceRb = 0;

  // ── window.knDiag — interactive diagnostics for devtools console ──
  //
  // Developer console controls are available on loopback origins. Enable via:
  //   - ?knDiag=1 URL parameter (ephemeral, one page load)
  //   - localStorage.setItem('kn-debug', '1') (persistent)
  //
  // Once enabled, e.g.:
  //   knDiag.replaySelfTest(30)        // is rollback replay deterministic?
  //   knDiag.replaySelfTest(30, 5)     // run 5 trials
  //   knDiag.tainted()                 // current taint bitmap summary
  //   knDiag.blockHashes()             // 128 RDRAM block hashes
  //   knDiag.dumpBlock(7)              // hex-dump a 64KB block
  // Dev-build flag: set via ?debug=1 URL param or KN_DEV_BUILD=1 in
  // localStorage. Dev builds throw on invariant violations so the test
  // suite catches regressions. Production builds log and continue.
  // (Rollback integrity spec §Core principle.)
  window.KN_DEV_BUILD = _diagnosticOptions.devBuild;

  window.knDiag =
    _diagnosticOptions.interactive &&
    (window.knDiag ||
      (() => {
        const getMod = () => window.EJS_emulator?.gameManager?.Module;
        let _hashBuf = 0;
        let _taintBuf = 0;
        let _resultBuf = 0;
        const ensureBufs = (mod) => {
          if (!mod?._malloc) return false;
          if (!_hashBuf) _hashBuf = mod._malloc(RDRAM_TAINT_BLOCKS * 4);
          if (!_taintBuf) _taintBuf = mod._malloc(RDRAM_TAINT_BLOCKS);
          if (!_resultBuf) _resultBuf = mod._malloc(8); // 2 × uint32
          return _hashBuf && _taintBuf && _resultBuf;
        };
        const api = {
          // Save → run N → hash → restore → run N → hash → compare.
          // n = frames to advance per trial. trials = how many trial pairs to run.
          // Returns array of {trial, deterministic, hashB, hashBprime}.
          replaySelfTest(n = 30, trials = 1) {
            const mod = getMod();
            if (!mod?._kn_replay_self_test) {
              const msg = 'knDiag: _kn_replay_self_test export missing — rebuild WASM core.';
              console.error(msg);
              api._showOverlay(`ERR\n${msg}`);
              if (typeof _syncLog === 'function') _syncLog(`SELFTEST ERROR ${msg}`);
              return null;
            }
            if (!ensureBufs(mod)) return null;
            const results = [];
            const fnow = mod._kn_get_frame?.() ?? -1;
            for (let t = 0; t < trials; t++) {
              const t0 = performance.now();
              const ret = mod._kn_replay_self_test(n, _resultBuf);
              const dt = performance.now() - t0;
              const view = new Uint32Array(mod.HEAPU8.buffer, _resultBuf, 2);
              const hashB = view[0] >>> 0;
              const hashBp = view[1] >>> 0;
              const ok = ret === 1;
              const errs = { '-1': 'OOM', '-2': 'serialize failed', '-3': 'unserialize failed' };
              let line;
              if (ret < 0) {
                line = `SELFTEST trial=${t + 1}/${trials} n=${n} frame=${fnow} ERROR ${errs[String(ret)] ?? ret}`;
                console.error(line);
              } else {
                line = `SELFTEST trial=${t + 1}/${trials} n=${n} frame=${fnow} ${ok ? 'DETERMINISTIC' : 'NON-DETERMINISTIC'} ms=${dt.toFixed(0)} hashB=0x${hashB.toString(16)} hashBprime=0x${hashBp.toString(16)}`;
                console.log(line);
              }
              // Stream to server-side session log so we can pull via admin API.
              if (typeof _syncLog === 'function') _syncLog(line);
              results.push({ trial: t + 1, deterministic: ok, hashB, hashBprime: hashBp, ms: dt, ret });
            }
            const wins = results.filter((r) => r.deterministic).length;
            const summary = `SELFTEST SUMMARY ${wins}/${trials} deterministic n=${n} frame=${fnow}`;
            console.log(summary);
            if (typeof _syncLog === 'function') _syncLog(summary);
            // If self-test failed, automatically run the local replay bisect
            // to identify which savestate bytes diverged. This is a SINGLE-
            // MACHINE test — no peer needed, no network — so the result is
            // guaranteed to reflect a true determinism gap (not a sync issue).
            const allOk = wins === trials;
            if (!allOk) {
              try {
                api.replayBisect(n);
              } catch (err) {
                console.error('replayBisect failed:', err);
              }
            }
            // On-screen result so the user doesn't need devtools.
            const detail = results
              .map((r) =>
                r.ret < 0
                  ? `T${r.trial}: ERR ${r.ret}`
                  : `T${r.trial}: ${r.deterministic ? '✓' : '✗'} B=${r.hashB.toString(16).slice(-6)} B'=${r.hashBprime.toString(16).slice(-6)}`,
              )
              .join('\n');
            api._showOverlay(
              `${allOk ? '✓ DETERMINISTIC' : '✗ NON-DETERMINISTIC'}\n` +
                `${wins}/${trials} ok | n=${n}f | frame=${fnow}\n${detail}\n${allOk ? '' : '(see console for byte-level bisect)'}`,
              allOk ? '#0f0' : '#f44',
            );
            return results;
          },

          // Single-machine determinism bisect: save state, run N frames, dump
          // savestate B; restore, run N frames again, dump savestate B'; diff
          // them byte-by-byte to find every diverging byte. No peer, no
          // network — pure local repeatability test. Output identifies the
          // exact savestate offsets where the C engine fails to be
          // deterministic across save/restore/replay cycles.
          //
          // Use after replaySelfTest reports NON-DETERMINISTIC, OR call
          // directly: knDiag.replayBisect(60).
          replayBisect(n = 30) {
            const mod = getMod();
            if (!mod?._kn_replay_self_test || !mod?._kn_get_state_size || !mod?._kn_get_state_for_frame) {
              console.error('knDiag.replayBisect: required exports missing — rebuild WASM core.');
              return null;
            }
            // We need direct access to the savestate buffers from BOTH runs.
            // The C self-test already does save→run→hash→restore→run→hash but
            // doesn't expose the full buffers. Workaround: do the same dance
            // in JS using kn_sync_read/write or retro_serialize via gm.getState.
            //
            // Simpler approach: reuse the rollback engine's ring buffer.
            // 1) Save current state via _kn_get_state_for_frame(currentFrame)
            // 2) retro_run × n via stepOneFrame loop
            // 3) Save state B via getState
            // 4) restore (first save) via loadState
            // 5) retro_run × n again
            // 6) Save state B' via getState
            // 7) Byte-diff B vs B'
            // This isn't perfect (uses gm.loadState which goes through the
            // libretro path) but it's good enough for finding a diverging
            // byte offset.
            const gm = window.EJS_emulator?.gameManager;
            if (!gm?.getState || !gm?.loadState) {
              console.error('knDiag.replayBisect: gm.getState/loadState missing.');
              return null;
            }
            const f0 = mod._kn_get_frame?.() ?? -1;
            console.log(`replayBisect: starting at frame ${f0}, n=${n}`);
            // Save A
            let stateA;
            try {
              stateA = new Uint8Array(gm.getState());
            } catch (e) {
              console.error('replayBisect: getState A failed:', e);
              return null;
            }
            const sizeA = stateA.length;
            console.log(`replayBisect: state size ${sizeA} bytes`);
            // Run N frames
            const stepOne = window.stepOneFrame || (() => {});
            for (let i = 0; i < n; i++) stepOne();
            // Save B
            let stateB;
            try {
              stateB = new Uint8Array(gm.getState());
            } catch (e) {
              console.error('replayBisect: getState B failed:', e);
              return null;
            }
            // Restore A
            try {
              gm.loadState(stateA);
            } catch (e) {
              console.error('replayBisect: loadState A failed:', e);
              return null;
            }
            // Run N frames again
            for (let i = 0; i < n; i++) stepOne();
            // Save B'
            let stateBp;
            try {
              stateBp = new Uint8Array(gm.getState());
            } catch (e) {
              console.error('replayBisect: getState B-prime failed:', e);
              return null;
            }
            // Diff B vs B'
            if (stateB.length !== stateBp.length) {
              const msg = `replayBisect: state size mismatch B=${stateB.length} Bprime=${stateBp.length}`;
              console.error(msg);
              if (typeof _syncLog === 'function') _syncLog(msg);
              return { error: 'size_mismatch', sizeB: stateB.length, sizeBprime: stateBp.length };
            }
            const diffOffsets = [];
            for (let i = 0; i < stateB.length; i++) {
              if (stateB[i] !== stateBp[i]) diffOffsets.push(i);
            }
            const summary = `replayBisect: ${diffOffsets.length}/${stateB.length} bytes differ between B and B' (frame ${f0}, n=${n})`;
            console.log(summary);
            if (typeof _syncLog === 'function') _syncLog(`SELFTEST-BISECT ${summary}`);
            if (diffOffsets.length === 0) {
              console.log('replayBisect: state save/restore appears deterministic at the savestate-buffer level.');
              api._showOverlay(`SELFTEST-BISECT\nDETERMINISTIC\n${diffOffsets.length} bytes differ`, '#0f0');
              return { deterministic: true, diffCount: 0 };
            }
            // Group consecutive offsets into ranges
            const ranges = [];
            let rangeStart = diffOffsets[0];
            let rangeEnd = diffOffsets[0];
            for (let i = 1; i < diffOffsets.length; i++) {
              if (diffOffsets[i] === rangeEnd + 1) {
                rangeEnd = diffOffsets[i];
              } else {
                ranges.push([rangeStart, rangeEnd]);
                rangeStart = diffOffsets[i];
                rangeEnd = diffOffsets[i];
              }
            }
            ranges.push([rangeStart, rangeEnd]);
            console.log(`replayBisect: ${ranges.length} contiguous diff ranges`);
            // Dump first 16 ranges with bytes
            const rdramOff = mod._kn_get_rdram_offset_in_state?.() ?? 0;
            const labelOffset = (off) => {
              if (rdramOff === 0) return `off=0x${off.toString(16)}`;
              if (off < rdramOff) return `HEADER off=0x${off.toString(16)}`;
              if (off < rdramOff + 0x800000)
                return `RDRAM rdram=0x${(off - rdramOff).toString(16)} kseg0=0x${(0x80000000 + off - rdramOff).toString(16).padStart(8, '0')}`;
              return `POST-RDRAM postOff=0x${(off - rdramOff - 0x800000).toString(16)}`;
            };
            for (let i = 0; i < Math.min(ranges.length, 16); i++) {
              const [s, e] = ranges[i];
              const len = e - s + 1;
              const bytesB = Array.from(stateB.slice(s, Math.min(s + 64, e + 1)))
                .map((x) => x.toString(16).padStart(2, '0'))
                .join('');
              const bytesBp = Array.from(stateBp.slice(s, Math.min(s + 64, e + 1)))
                .map((x) => x.toString(16).padStart(2, '0'))
                .join('');
              const line = `SELFTEST-BISECT range ${i + 1}/${ranges.length} ${labelOffset(s)} len=${len} B=${bytesB} Bp=${bytesBp}`;
              console.log(line);
              if (typeof _syncLog === 'function') _syncLog(line);
            }
            const overlay = ranges
              .slice(0, 5)
              .map(([s, e]) => `${labelOffset(s)} ×${e - s + 1}`)
              .join('\n');
            api._showOverlay(
              `SELFTEST-BISECT\n✗ ${diffOffsets.length} bytes differ\n${ranges.length} ranges\n\n${overlay}\n\n(see console)`,
              '#f44',
            );
            return { deterministic: false, diffCount: diffOffsets.length, ranges };
          },

          // ── Transport override ───────────────────────────────────────
          // Force the next match's rollback transport to a specific mode.
          // Useful for A/B testing reliable vs unreliable on the same
          // network without rebuilding. Takes effect at the next game
          // start (host broadcasts at lockstep-ready time). On the host
          // during a match it also takes effect now and is broadcast, as at
          // the start: only the host's word sets the transport.
          //
          //   knDiag.setTransport('dual')        // reliable history plus fast current input
          //   knDiag.setTransport('unreliable')  // unordered + redundancy
          //   knDiag.setTransport('reliable')    // ordered TCP-like
          //   knDiag.setTransport(null)          // use the lobby choice at the next start
          setTransport(mode) {
            if (mode == null) {
              window._knTransportOverride = undefined;
              console.log('transport override cleared');
              return null;
            }
            if (mode !== 'dual' && mode !== 'reliable' && mode !== 'unreliable') {
              console.error('setTransport: mode must be dual, reliable or unreliable');
              return null;
            }
            window._knTransportOverride = mode;
            if (_playerSlot === 0 && _phase === PHASE_RUNNING) {
              if (mode !== 'unreliable' && _rbTransport === 'unreliable') _switchInputsToReliable('knDiag');
              _rbTransport = mode;
              for (const p of Object.values(_peers)) {
                if (p.dc?.readyState !== 'open') continue;
                try {
                  _sendInputTransport(p.dc, mode);
                } catch (_) {}
              }
              _syncLog(`rb-transport: host broadcast=${mode} (knDiag, mid-match)`);
              return mode;
            }
            console.log(`transport override set to: ${mode} (takes effect at next match start)`);
            return mode;
          },

          // ── Network simulator ────────────────────────────────────────
          //
          // Wraps every active peer's DataChannel.send() to inject
          // configurable jitter and packet drop. Lets you reproduce
          // jittery-network conditions deterministically without waiting
          // for real WiFi to misbehave.
          //
          // Usage:
          //   knDiag.netsim({jitterMs: 100, dropPct: 5})  // start
          //   knDiag.netsim({jitterMs: 200})               // change params
          //   knDiag.netsim(null)                          // restore normal
          //   knDiag.netsim()                              // show current
          //
          // Effect: outgoing packets from THIS tab to peers get a uniform
          // random delay in [0, jitterMs] ms before actually being sent,
          // and dropPct% are dropped entirely. The peer experiences this
          // as if the network had that latency/loss profile.
          //
          // Persistent across new peer connections — netsim wraps any DC
          // that opens after enable, until you call netsim(null).
          netsim(spec) {
            // Show current state
            if (spec === undefined) {
              const cur = window._knNetsim;
              // Normalize the return shape so the wrappedDcs Map gets
              // reported as a number instead of a serialized {} object.
              const view = cur
                ? { jitterMs: cur.jitterMs, dropPct: cur.dropPct, wrappedDcs: cur.wrappedDcs.size }
                : null;
              console.log('knDiag.netsim:', view);
              return view;
            }
            // Disable
            if (spec === null) {
              const cur = window._knNetsim;
              if (!cur) {
                console.log('knDiag.netsim: not active');
                return null;
              }
              // Restore all wrapped DCs
              for (const [dc, original] of cur.wrappedDcs) {
                try {
                  dc.send = original;
                } catch (_) {}
              }
              window._knNetsim = null;
              console.log('knDiag.netsim: disabled, restored', cur.wrappedDcs.size, 'DCs');
              api._showOverlay('NETSIM disabled', '#0f0');
              return null;
            }
            // Enable / update
            const jitterMs = Math.max(0, Number(spec?.jitterMs) || 0);
            const dropPct = Math.max(0, Math.min(100, Number(spec?.dropPct) || 0));
            const config = { jitterMs, dropPct, wrappedDcs: new Map() };
            window._knNetsim = config;

            // Wrapper factory — captures the original send function and
            // returns a function that delays/drops accordingly. Each DC
            // gets its own wrapper so we can restore them all later.
            const wrap = (dc) => {
              if (config.wrappedDcs.has(dc)) return;
              const original = dc.send.bind(dc);
              config.wrappedDcs.set(dc, dc.send);
              dc.send = function (data) {
                const cfg = window._knNetsim;
                if (!cfg) return original(data);
                if (cfg.dropPct > 0 && Math.random() * 100 < cfg.dropPct) {
                  return; // dropped
                }
                if (cfg.jitterMs > 0) {
                  const delay = Math.random() * cfg.jitterMs;
                  setTimeout(() => {
                    try {
                      original(data);
                    } catch (_) {}
                  }, delay);
                  return;
                }
                return original(data);
              };
            };

            // Wrap all currently-active peer DCs
            const peers = window._peers || (window.KNState && KNState.peers) || {};
            for (const p of Object.values(peers)) {
              if (p?.dc?.readyState === 'open') wrap(p.dc);
              if (p?.rbDc?.readyState === 'open') wrap(p.rbDc);
            }

            // Also install a hook so any DC that OPENS after enable also
            // gets wrapped. We can't easily intercept future DCs without
            // a global hook, so we expose a manual rewrap helper.
            window._knNetsimRewrap = () => {
              const peers2 = window._peers || (window.KNState && KNState.peers) || {};
              for (const p of Object.values(peers2)) {
                if (p?.dc?.readyState === 'open') wrap(p.dc);
                if (p?.rbDc?.readyState === 'open') wrap(p.rbDc);
              }
            };

            const msg = `NETSIM: jitter=${jitterMs}ms drop=${dropPct}% dcs=${config.wrappedDcs.size}`;
            console.log('knDiag.netsim enabled:', { jitterMs, dropPct, wrappedDcs: config.wrappedDcs.size });
            _syncLog?.(msg);
            api._showOverlay(msg, '#fa0');
            return { jitterMs, dropPct, wrappedDcs: config.wrappedDcs.size };
          },

          // Show a result overlay div in the corner of the game page. Mobile-
          // friendly read-out so devtools/USB cable aren't needed.
          _showOverlay(text, color = '#fff') {
            let div = document.getElementById('kn-selftest-overlay');
            if (!div) {
              div = document.createElement('div');
              div.id = 'kn-selftest-overlay';
              div.style.cssText = [
                'position:fixed',
                'top:8px',
                'right:8px',
                'background:rgba(0,0,0,0.85)',
                'color:#fff',
                'font:12px/1.3 monospace',
                'padding:8px 10px',
                'border-radius:6px',
                'border:1px solid #444',
                'z-index:99999',
                'white-space:pre',
                'max-width:90vw',
                'max-height:80vh',
                'overflow:auto',
                'pointer-events:auto',
              ].join(';');
              // Tap to dismiss.
              div.onclick = () => div.remove();
              document.body.appendChild(div);
            }
            div.style.color = color;
            div.textContent = String(text);
          },
          // Read taint bitmap. Returns array of tainted block indices and the
          // raw bitmap as a string of '0'/'1'.
          tainted() {
            const mod = getMod();
            if (!mod?._kn_get_taint_blocks) {
              console.error('knDiag: _kn_get_taint_blocks missing.');
              return null;
            }
            if (!ensureBufs(mod)) return null;
            mod._kn_get_taint_blocks(_taintBuf, RDRAM_TAINT_BLOCKS);
            const view = new Uint8Array(mod.HEAPU8.buffer, _taintBuf, RDRAM_TAINT_BLOCKS);
            const tainted = [];
            const bitmap = [];
            for (let i = 0; i < RDRAM_TAINT_BLOCKS; i++) {
              bitmap.push(view[i] ? '1' : '0');
              if (view[i]) tainted.push(i);
            }
            const out = { count: tainted.length, blocks: tainted, bitmap: bitmap.join('') };
            console.log(`knDiag.tainted: ${out.count}/${RDRAM_TAINT_BLOCKS} blocks tainted: [${tainted.join(',')}]`);
            return out;
          },
          // Get all 128 block hashes (one uint32 per 64KB block).
          blockHashes() {
            const mod = getMod();
            if (!mod?._kn_rdram_block_hashes) {
              console.error('knDiag: _kn_rdram_block_hashes missing.');
              return null;
            }
            if (!ensureBufs(mod)) return null;
            mod._kn_rdram_block_hashes(_hashBuf, RDRAM_TAINT_BLOCKS);
            const view = new Uint32Array(mod.HEAPU8.buffer, _hashBuf, RDRAM_TAINT_BLOCKS);
            const hashes = Array.from(view).map((h) => (h >>> 0).toString(16).padStart(8, '0'));
            console.log(`knDiag.blockHashes (128 blocks):`);
            for (let i = 0; i < 128; i += 8) {
              console.log(
                `  blk${i.toString().padStart(3, ' ')}-${(i + 7).toString().padStart(3, ' ')}: ${hashes.slice(i, i + 8).join(' ')}`,
              );
            }
            return hashes;
          },
          // Hex-dump the first `bytes` bytes of a 64KB RDRAM block. Returns
          // an object containing hex, ascii, float interpretations, and the
          // raw Uint8Array. Logs a formatted view to console for visual scan.
          dumpBlock(blockIdx, bytes = 256) {
            const mod = getMod();
            if (!mod?._kn_get_rdram_ptr) {
              console.error('knDiag.dumpBlock: _kn_get_rdram_ptr export missing — rebuild WASM core.');
              return null;
            }
            const rdramPtr = mod._kn_get_rdram_ptr();
            const offset = rdramPtr + blockIdx * 0x10000;
            const u8 = new Uint8Array(mod.HEAPU8.buffer, offset, bytes);
            // Snapshot copy so subsequent emulator writes don't mutate it.
            const snap = new Uint8Array(u8);
            const hex = Array.from(snap)
              .map((b) => b.toString(16).padStart(2, '0'))
              .join('');
            const ascii = Array.from(snap)
              .map((b) => (b >= 0x20 && b < 0x7f ? String.fromCharCode(b) : '.'))
              .join('');
            // Interpret first 32 bytes as 8 little-endian floats — useful for
            // spotting player coords / physics state.
            const floats = [];
            const dv = new DataView(snap.buffer, snap.byteOffset, snap.byteLength);
            for (let i = 0; i + 4 <= Math.min(snap.byteLength, 32); i += 4) {
              floats.push(dv.getFloat32(i, true).toExponential(3));
            }
            console.log(`knDiag.dumpBlock(${blockIdx}, 0x${(blockIdx * 0x10000).toString(16)}, ${bytes}B):`);
            for (let i = 0; i < snap.length; i += 16) {
              const row = Array.from(snap.slice(i, i + 16))
                .map((b) => b.toString(16).padStart(2, '0'))
                .join(' ');
              const aRow = ascii.slice(i, i + 16);
              console.log(`  ${i.toString(16).padStart(4, '0')}: ${row}  ${aRow}`);
            }
            console.log(`  floats[0..7]: ${floats.join(' ')}`);
            return { hex, ascii, floats, bytes: snap };
          },
          // Comprehensive snapshot — captures everything we have access to in
          // a single call. Returns an object you can stash, share, or compare.
          // Optionally dumps raw bytes from `dumpBlocks` (array of block indices).
          snapshot(opts = {}) {
            const mod = getMod();
            if (!mod) return null;
            if (!ensureBufs(mod)) return null;
            const { dumpBlocks = [], byteCount = 256 } = opts;
            const out = {
              frame: mod._kn_get_frame?.() ?? null,
              rollbackCount: mod._kn_get_rollback_count?.() ?? null,
              predictionCount: mod._kn_get_prediction_count?.() ?? null,
              correctPredictions: mod._kn_get_correct_predictions?.() ?? null,
              maxDepth: mod._kn_get_max_depth?.() ?? null,
              failedRollbacks: mod._kn_get_failed_rollbacks?.() ?? null,
              clobberedPredictions: mod._kn_get_clobbered_predictions?.() ?? null,
              softfloatState: mod._kn_get_softfloat_state?.() ?? null,
              hiddenFingerprint: mod._kn_get_hidden_state_fingerprint?.() ?? null,
              gameplayHash: mod._kn_gameplay_hash?.(-1) ?? null,
              gameStateHash: mod._kn_game_state_hash?.(-1) ?? null,
              fullStateHash: mod._kn_full_state_hash?.(-1) ?? null,
              taintBlocks: null,
              taintCount: null,
              blockHashes: null,
              rawBlocks: {},
            };
            if (mod._kn_get_taint_blocks) {
              mod._kn_get_taint_blocks(_taintBuf, RDRAM_TAINT_BLOCKS);
              const t = new Uint8Array(mod.HEAPU8.buffer, _taintBuf, RDRAM_TAINT_BLOCKS);
              out.taintBlocks = Array.from(t);
              out.taintCount = out.taintBlocks.filter((x) => x).length;
            }
            if (mod._kn_rdram_block_hashes) {
              mod._kn_rdram_block_hashes(_hashBuf, RDRAM_TAINT_BLOCKS);
              const h = new Uint32Array(mod.HEAPU8.buffer, _hashBuf, RDRAM_TAINT_BLOCKS);
              out.blockHashes = Array.from(h).map((v) => (v >>> 0).toString(16).padStart(8, '0'));
            }
            if (mod._kn_get_rdram_ptr) {
              const rdramPtr = mod._kn_get_rdram_ptr();
              for (const idx of dumpBlocks) {
                const off = rdramPtr + idx * 0x10000;
                const slice = new Uint8Array(mod.HEAPU8.buffer, off, byteCount);
                out.rawBlocks[idx] = Array.from(slice)
                  .map((b) => b.toString(16).padStart(2, '0'))
                  .join('');
              }
            }
            console.log('knDiag.snapshot:', out);
            return out;
          },
          // Returns the current frame counter.
          frame() {
            const mod = getMod();
            return mod?._kn_get_frame?.() ?? null;
          },
          splitStateStats() {
            const mod = getMod();
            if (!mod?._kn_get_split_state_stats || !mod?._malloc || !mod.HEAPU32) {
              console.error('knDiag.splitStateStats: split state exports missing — rebuild WASM core.');
              return null;
            }
            const ptr = mod._malloc(8 * 4);
            if (!ptr) return null;
            try {
              const n = mod._kn_get_split_state_stats(ptr, 8);
              if (n <= 0) return null;
              const v = new Uint32Array(mod.HEAPU32.buffer, ptr, 8);
              const out = {
                backend: v[0] === 1 ? 'split-rdram' : 'retro',
                saves: v[1],
                restores: v[2],
                saveFailures: v[3],
                restoreFailures: v[4],
                lastCpuBytes: v[5],
                rdramBytes: v[6],
                cpuCapacity: v[7],
              };
              console.log('knDiag.splitStateStats:', out);
              return out;
            } finally {
              mod._free?.(ptr);
            }
          },
          /* Phase A1 delta-save measurement: flip phase manually around
           * match start/end, then read stats at end. Two phase buckets
           * (out-of-match, in-match) since menu vs match write patterns
           * differ a lot. Stats are an upper bound on per-save dirty rate
           * — sampled every 8th save, so the "8-frame change set" measured
           *  is ≥ the true per-frame dirty set. Use to decide whether the
           * delta-save refactor is worth pursuing. */
          setDeltaPhase(inMatch) {
            const mod = getMod();
            if (!mod?._kn_set_delta_phase) {
              console.error('knDiag.setDeltaPhase: export missing — rebuild WASM core.');
              return null;
            }
            mod._kn_set_delta_phase(inMatch ? 1 : 0);
            console.log(`knDiag.setDeltaPhase: in_match=${inMatch ? 1 : 0}`);
            return inMatch ? 1 : 0;
          },
          deltaStats() {
            const mod = getMod();
            if (!mod?._kn_get_delta_stats || !mod?._malloc || !mod.HEAPU32) {
              console.error('knDiag.deltaStats: export missing — rebuild WASM core.');
              return null;
            }
            const ptr = mod._malloc(24 * 4);
            if (!ptr) return null;
            try {
              const n = mod._kn_get_delta_stats(ptr, 24);
              if (n <= 0) return null;
              const v = new Uint32Array(mod.HEAPU32.buffer, ptr, 24);
              const summarize = (base) => {
                const samples = v[base + 0];
                const totalLo = v[base + 1];
                const totalHi = v[base + 2];
                const total = totalHi * 0x100000000 + totalLo;
                const max = v[base + 3];
                const min = v[base + 4];
                const blocks = v[base + 5];
                const blockKB = v[base + 6];
                const avgDirtyBlocks = samples > 0 ? total / samples : 0;
                const avgDirtyPct = blocks > 0 ? (avgDirtyBlocks / blocks) * 100 : 0;
                return {
                  samples,
                  avgDirtyBlocks: Number(avgDirtyBlocks.toFixed(2)),
                  avgDirtyPct: Number(avgDirtyPct.toFixed(1)),
                  maxDirtyBlocks: max,
                  minDirtyBlocks: samples > 0 ? min : null,
                  blockCount: blocks,
                  blockKB,
                  estDirtyKBPerSave: Number((avgDirtyBlocks * blockKB).toFixed(1)),
                };
              };
              const restoreCopiedLo = v[18];
              const restoreCopiedHi = v[19];
              const restoreSkippedLo = v[20];
              const restoreSkippedHi = v[21];
              const restoreCopied = restoreCopiedHi * 0x100000000 + restoreCopiedLo;
              const restoreSkipped = restoreSkippedHi * 0x100000000 + restoreSkippedLo;
              const restoreCountDelta = v[16];
              const restoreCountFull = v[17];
              const validationFailures = v[22];
              const flags = v[23];
              const restoreTotalBlocks = restoreCopied + restoreSkipped;
              const out = {
                outOfMatch: summarize(0),
                inMatch: summarize(8),
                restore: {
                  countDelta: restoreCountDelta,
                  countFull: restoreCountFull,
                  blocksCopied: restoreCopied,
                  blocksSkipped: restoreSkipped,
                  avgSkippedPct:
                    restoreTotalBlocks > 0 ? Number(((restoreSkipped / restoreTotalBlocks) * 100).toFixed(1)) : 0,
                  validationFailures,
                },
                flags: {
                  saveEnabled: !!(flags & 1),
                  restoreEnabled: !!(flags & 2),
                  validateEnabled: !!(flags & 4),
                },
              };
              console.log('knDiag.deltaStats:', out);
              return out;
            } finally {
              mod._free?.(ptr);
            }
          },
          /* Phase A2: enable delta restore (real perf win) and validation
           * harness (parallel full-restore + hash compare; logs FATAL
           * DELTA-RESTORE-MISMATCH on any mismatch). Recommend turning
           * BOTH on for testing, then disable validate after silent run. */
          setDeltaRestore(enabled) {
            const mod = getMod();
            if (!mod?._kn_set_delta_restore) {
              console.error('knDiag.setDeltaRestore: export missing — rebuild WASM core.');
              return null;
            }
            mod._kn_set_delta_restore(enabled ? 1 : 0);
            console.log(`knDiag.setDeltaRestore: enabled=${enabled ? 1 : 0}`);
            return enabled ? 1 : 0;
          },
          setDeltaValidate(enabled) {
            const mod = getMod();
            if (!mod?._kn_set_delta_validate) {
              console.error('knDiag.setDeltaValidate: export missing — rebuild WASM core.');
              return null;
            }
            mod._kn_set_delta_validate(enabled ? 1 : 0);
            console.log(`knDiag.setDeltaValidate: enabled=${enabled ? 1 : 0}`);
            return enabled ? 1 : 0;
          },
          /* Phase A3: sparse save (only memcpy dirty blocks per save).
           * The actual perf win — saves drop from ~1 ms to ~150 µs each.
           * Toggle ON for testing, observe gameplay + knDiag.deltaStats(). */
          setDeltaSaveSparse(enabled) {
            const mod = getMod();
            if (!mod?._kn_set_delta_save_sparse) {
              console.error('knDiag.setDeltaSaveSparse: export missing — rebuild WASM core.');
              return null;
            }
            mod._kn_set_delta_save_sparse(enabled ? 1 : 0);
            console.log(`knDiag.setDeltaSaveSparse: enabled=${enabled ? 1 : 0}`);
            return enabled ? 1 : 0;
          },
          // Helper: are we even running with the rollback core? Useful sanity check.
          ready() {
            const mod = getMod();
            const ok = !!mod?._kn_replay_self_test && !!mod?._kn_rdram_block_hashes && !!mod?._kn_get_taint_blocks;
            console.log(
              `knDiag.ready: ${ok ? 'YES' : 'NO'} ` +
                `(replay_self_test=${!!mod?._kn_replay_self_test}, ` +
                `block_hashes=${!!mod?._kn_rdram_block_hashes}, ` +
                `taint_blocks=${!!mod?._kn_get_taint_blocks})`,
            );
            return ok;
          },
        };
        return api;
      })());

  // Pending peer block-hash snapshots for desync localization. Key: frame.
  window._rbPendingBlocks = window._rbPendingBlocks || {};
  // Our own block-hash snapshots, sampled at the SAME time we sent them to
  // the peer. Used for frame-exact diff on mismatch — comparing live RDRAM
  // at diff-processing time would introduce temporal skew and produce false
  // "diffs" that are just the game advancing between sample and compare.
  window._rbLocalBlocks = window._rbLocalBlocks || {};
  window._rbLocalTaint = window._rbLocalTaint || {};

  // Full RDRAM hash — hashes all 128 × 64KB blocks (8MB total) via kn_rdram_block_hashes.
  // Returns a single uint32 combining all block hashes. ~1-2ms on mobile.
  let _rbHashBufPtr = 0;

  // Read input from C ring buffer for a given slot/frame.
  // Returns input object compatible with writeInputToMemory.
  const _rbGetInput = (mod, slot, frame) => {
    if (!_rbInputPtr || !mod._kn_get_input) return KNShared.ZERO_INPUT;
    const present = mod._kn_get_input(
      slot,
      frame,
      _rbInputPtr,
      _rbInputPtr + 4,
      _rbInputPtr + 8,
      _rbInputPtr + 12,
      _rbInputPtr + 16,
    );
    if (!present) return KNShared.ZERO_INPUT;
    const heap = new Int32Array(mod.HEAPU8.buffer, _rbInputPtr, 5);
    return { buttons: heap[0], lx: heap[1], ly: heap[2], cx: heap[3], cy: heap[4] };
  };

  // The inputs the engine applies on `frame` (applyFrame = frame - delay),
  // read from its ring and written to the controllers, every slot's at once.
  // Returns this page's own. Every slot, local included, is applied at
  // applyFrame, so an input sampled at frame F runs at F + delay on every
  // peer — the GGPO model, where input delay applies to everyone's input
  // alike. Applying local input at the current frame (the previous "true
  // rollback" split) made each peer simulate its own input `delay` frames
  // earlier than the other peer did, so peers diverged as soon as anyone
  // pressed anything. True-rollback mode keeps a small delay (jitter-sized,
  // see _recomputeDelay) and leaves the rest of the latency to rollback; the
  // C replay path applies local input the same way (kn_pre_tick replay
  // branch). Legacy mode differs only in its delay sizing and thresholds.
  // tick() and the catch-up (_catchUpSlice) both write a forward frame's
  // inputs here.
  const _writeRingInputs = (mod, applyFrame) => {
    for (let zs = 0; zs < 4; zs++) writeInputToMemory(zs, 0);
    if (RB_TRUE_ROLLBACK) {
      const localApplied = applyFrame >= 0 ? _rbGetInput(mod, _playerSlot, applyFrame) : KNShared.ZERO_INPUT;
      writeInputToMemory(_playerSlot, localApplied);
      if (applyFrame >= 0) {
        for (let s = 0; s < rb_numPlayers; s++) {
          if (s === _playerSlot) continue;
          writeInputToMemory(s, _rbGetInput(mod, s, applyFrame));
        }
      }
      return localApplied;
    }
    if (applyFrame < 0) return KNShared.ZERO_INPUT;
    let localApplied = KNShared.ZERO_INPUT;
    for (let s = 0; s < rb_numPlayers; s++) {
      const inp = _rbGetInput(mod, s, applyFrame);
      writeInputToMemory(s, inp);
      if (s === _playerSlot) localApplied = inp;
    }
    return localApplied;
  };

  // Bounds on legitimate remote input frames, shared by _processInputPacket's
  // guard and the rollback-init backfill.
  const INPUT_PAST_WINDOW_FRAMES = 240; // ~4s at 60fps — generous for a stalled peer
  const INPUT_FUTURE_MARGIN_FRAMES = 60; // 1s past delay buffer

  // Host: an input that ran before a watched frame (_followUpWatches) and
  // differs from the prediction it replaces means the state sent for that
  // frame may no longer be this page's (specs/sync_follow_up.qnt). C counts
  // every such difference in its breakdown before it decides whether it can
  // roll back, so a skipped (DEEP-MISPREDICT-SKIP) or failed rollback counts
  // too. A breakdown that cannot be read counts as a difference: that can
  // only cost a follow-up, never keep a state that changed.
  // Host: for a guest sent a state while it was unconfirmed, the frame of
  // that state, the delay it ran under, and whether an input that ran before
  // it has since differed from its prediction (specs/sync_follow_up.qnt).
  // Set as the state is taken.
  const _followUpWatches = new Map();
  // Host: per guest, the newest direct answer (_answerDirectSyncRequest). Only
  // its completion schedules the follow-up; resetPeerState clears it (I2).
  const _directAnswerNewest = new Map(); // sid -> token
  // The buffer belongs to the module that allocated it: EmulatorJS can
  // replace the module between matches, and stopSync drops it with the
  // other scratch buffers.
  let _mispredBufPtr = 0;
  let _mispredBufMod = null;
  const _mispredTotal = (mod) => {
    if (!mod?._kn_get_mispred_breakdown || !mod._malloc) return -1;
    if (_mispredBufMod !== mod) {
      _mispredBufPtr = 0;
      _mispredBufMod = mod;
    }
    if (!_mispredBufPtr) _mispredBufPtr = mod._malloc(12);
    if (!_mispredBufPtr || mod._kn_get_mispred_breakdown(_mispredBufPtr, 3) !== 3) return -1;
    const at = _mispredBufPtr >> 2;
    return mod.HEAP32[at] + mod.HEAP32[at + 1] + mod.HEAP32[at + 2];
  };
  const _feedWatched = (mod, slot, frame, feed) => {
    // A real input past the rollback window that differs from what was
    // predicted cannot be applied (C: DEEP-MISPREDICT-SKIP counts a failed
    // rollback): the pages have split for certain. Escalated as an overdue
    // ask is (specs/ask_escalation.qnt, lateMismatch).
    const failedBefore = mod?._kn_get_failed_rollbacks?.() ?? -1;
    const result = _feedWatchedFrame(mod, slot, frame, feed);
    // C has this slot's input: it records predictions for it again.
    delete _awaitFirstInputAfterReset[slot];
    const failedAfter = mod?._kn_get_failed_rollbacks?.() ?? -1;
    if (failedBefore >= 0 && failedAfter > failedBefore) _onPastWindowMismatch(slot, frame);
    return result;
  };
  // Only an input that ran before the watched frame counts: one labelled f
  // runs at f + delay, so the state at the start of F holds inputs labelled
  // at most F - 1 - delay, with the delay that state ran under (w.delay).
  const _feedWatchedFrame = (mod, slot, frame, feed) => {
    let watched = false;
    for (const w of _followUpWatches.values()) if (!w.changed && frame <= w.frame - 1 - w.delay) watched = true;
    if (!watched) return feed();
    const before = _mispredTotal(mod);
    const result = feed();
    const after = _mispredTotal(mod);
    for (const [sid, w] of _followUpWatches) {
      if (w.changed || !window.KNCore.syncFollowUp.changesWatchedFrame(frame, w.frame, w.delay, before, after))
        continue;
      w.changed = true;
      _syncLog(
        `SYNC-FOLLOW-UP-NEEDED target=${sid} frame=${w.frame} delay=${w.delay}: slot ${slot} f=${frame} ` +
          `differed from its prediction`,
      );
    }
    return result;
  };

  const _feedCInput = (mod, slot, frame, input) => {
    if (!mod?._kn_feed_input || !input || slot === null || slot === undefined || frame < 0) return false;
    _feedWatched(mod, slot, frame, () =>
      mod._kn_feed_input(
        Number(slot),
        Number(frame),
        input.buttons | 0,
        input.lx | 0,
        input.ly | 0,
        input.cx | 0,
        input.cy | 0,
      ),
    );
    return true;
  };

  const _backfillCInputsFromJs = (mod, reason) => {
    if (!mod?._kn_feed_input) return;
    const maxWindow = Math.min(INPUT_PAST_WINDOW_FRAMES, Math.max(60, _rbRollbackMax + DELAY_FRAMES + 8));
    const startFrame = Math.max(0, _frameNum - maxWindow);
    const endFrame = _frameNum + DELAY_FRAMES + INPUT_FUTURE_MARGIN_FRAMES;
    let localFed = 0;
    let remoteFed = 0;
    let fedThrough = _frameNum;

    for (let f = startFrame; f <= _frameNum; f++) {
      if (_feedCInput(mod, _playerSlot, f, _localInputs[f])) localFed++;
    }
    for (const [slotKey, frames] of Object.entries(_remoteInputs)) {
      const slot = Number(slotKey);
      if (!Number.isFinite(slot) || slot === _playerSlot) continue;
      for (let frame = startFrame; frame <= endFrame; frame++) {
        const input = frames?.[frame];
        // Past _frameNum a ZERO_INPUT is a late-join placeholder, not a received input. Fed as
        // real, a different real input arriving later would overwrite it without a rollback.
        // (Placeholders at or before _frameNum are fed, as before.)
        if (!input || frame < _admissionInputFloor(slot) || (frame > _frameNum && input === KNShared.ZERO_INPUT))
          continue;
        _primeLateJoinInactiveInput(mod, slot);
        if (_feedCInput(mod, slot, frame, input)) {
          remoteFed++;
          fedThrough = Math.max(fedThrough, frame);
        }
      }
    }

    if (localFed || remoteFed) {
      _syncLog(
        `C-INPUT-BACKFILL reason=${reason} f=${_frameNum} range=${startFrame}-${fedThrough} ` +
          `local=${localFed} remote=${remoteFed}`,
      );
    }
  };

  // Guest: a resync has just put this page on the host's frame `frame`
  // (specs/resync_inputs.qnt). When the page was behind, the jump skipped
  // frames: it never made its own inputs for them, and it may have dropped
  // the host's as out of range while it was far behind. Neither side resends
  // on its own, so both would wait on the hole until the stall deadline,
  // give up on each other and resync again.
  //  - Inputs keyed before frame - delay are in the loaded state already:
  //    settled, never waited for.
  //  - This page's inputs from there up to `frame` are still to be applied.
  //    The ones it never made are made now (neutral). All of them are sent,
  //    the ones made earlier too: this page may have made one while it ran
  //    ahead, before it was taken back and moved forward again, and a peer
  //    far behind at the time dropped it as out of range.
  //  - The peers' inputs for the same range that are missing are asked for.
  const _settleInputsAtResync = (mod, frame, recoveryId = 0) => {
    const from = Math.max(0, frame - DELAY_FRAMES);
    const made = [];
    const own = [];
    if (_playerSlot !== null && _playerSlot !== undefined) {
      for (let f = from; f < frame; f++) {
        own.push(f);
        if (_localInputs[f] === undefined) {
          _localInputs[f] = KNShared.ZERO_INPUT;
          made.push(f);
        }
        // Every one is handed to the engine again, the ones made earlier
        // too: its input ring holds 256 frames, and a page that ran further
        // ahead than that before it was taken back has written over the
        // slot. The peers apply what is sent below; this page must apply
        // the same.
        _feedCInput(mod, _playerSlot, f, _localInputs[f]);
      }
    }
    const asked = [];
    for (const [sid, peer] of Object.entries(_peers)) {
      if (peer.slot === null || peer.slot === undefined || _isPeerPendingLateJoin(sid, peer)) continue;
      _settleInputsBefore(peer.slot, frame);
      if (peer.dc?.readyState !== 'open') continue;
      try {
        // Every peer waits on this page's inputs, not only the host that
        // sent the state: tell each one where they start again.
        // Always, even with none of its own to resend: the host's
        // escalation push is answered by it (specs/ask_escalation.qnt).
        peer.dc.send(`inputs-settled:${from}`);
        if (peer.slot === 0 && recoveryId > 0) peer.dc.send(`recovery-settled:${from}:${recoveryId}`);
        for (const f of own) {
          peer.dc.send(KNShared.encodeInput(f, _localInputs[f]).buffer);
          _confirmAuthoredOwnerInput(f);
        }
        const askedAt = (_inputAskedAt[peer.slot] ??= {});
        const askedNow = performance.now();
        for (let f = from; f < frame; f++) {
          const have = _remoteInputs[peer.slot]?.[f];
          if (have !== undefined && have !== KNShared.ZERO_INPUT) continue;
          peer.dc.send(`resend:${f}`);
          // The stall's asking (_askForMissingInputs) waits its interval
          // before asking for these again.
          askedAt[f] = askedNow;
          asked.push(`${peer.slot}@${f}`);
        }
      } catch (err) {
        _syncLog(`RESYNC-INPUTS send failed slot=${peer.slot}: ${err}`);
      }
    }
    if (own.length || asked.length) {
      _syncLog(
        `RESYNC-INPUTS f=${frame} settledBefore=${from} sent=[${own.join(',')}] made=[${made.join(',')}] asked=[${asked.join(',')}]`,
      );
    }
  };

  // While the rollback input stall waits on a peer's inputs, ask the peer
  // to send again the ones this page waits for and knows it has made: up to
  // the newest it received or dropped as too far ahead. A page far behind
  // drops a peer's inputs as out of range, and the peer sends each one once:
  // after a freeze the returning page caught up to that hole and waited,
  // while the peer waited on the inputs the page could not make yet, and the
  // resync that ends the split waited on both until its deadline
  // (specs/resync_inputs.qnt, ASK_FOR_MISSING). Which frames is
  // KNCore.framesToAskFor (web/src/input-ask.ts, proved). The peer answers
  // `resend:` from the inputs it keeps (600 frames); one it no longer has is
  // ignored there, and the stall's own deadline still applies.
  const RB_INPUT_ASK_EVERY_MS = 500;
  const RB_INPUT_ASK_MAX = 32;
  const _askForMissingInputs = (peer, applyFrame, windowEdge) => {
    const slot = peer.slot;
    if (peer.dc?.readyState !== 'open') return;
    const from = Math.max(0, windowEdge, _inputFloor(slot));
    if (applyFrame < from) return;
    const peerHas = Math.max(_lastRemoteFramePerSlot[slot] ?? -1, _inputDroppedAheadUpTo[slot] ?? -1);
    const have = [];
    for (let f = from; f <= applyFrame; f++) have.push(!!_remoteInputs[slot]?.[f]);
    const frames = window.KNCore.framesToAskFor(have, from, applyFrame, peerHas, RB_INPUT_ASK_MAX);
    const askedAt = (_inputAskedAt[slot] ??= {});
    for (const f of Object.keys(askedAt)) if (Number(f) < from) delete askedAt[f];
    if (frames.length === 0) return;
    const now = performance.now();
    const sent = [];
    for (const f of frames) {
      if (now - (askedAt[f] ?? -Infinity) < RB_INPUT_ASK_EVERY_MS) continue;
      try {
        peer.dc.send(`resend:${f}`);
      } catch (_) {
        break;
      }
      askedAt[f] = now;
      sent.push(f);
    }
    // Counted only when the oldest missing frame itself was asked for: asks
    // for later frames alone would reach the threshold in milliseconds.
    if (sent.includes(frames[0])) _countOverdueAsk(peer, frames[0], now);
    if (sent.length) {
      _syncLog(
        `RB-INPUT-ASK f=${_frameNum} slot=${slot} frames=${sent[0]}..${sent.at(-1)} count=${sent.length} peerHas=${peerHas}` +
          ` dcBuffered=${peer.dc?.bufferedAmount ?? -1} dcLabel=${peer.dc?.label ?? ''} dcId=${peer.dc?.id ?? -1}` +
          ` pc=${peer.pc?.connectionState ?? 'none'} pcIsDcs=${peer.dc?._knPc === peer.pc} wall=${Date.now()}`,
      );
    }
  };

  // One more ask for the oldest frame this page waits on from `peer`. Past
  // the thresholds the ask is overdue: the host pushes its state to that
  // guest unasked (the guest applies it as a state the host sent for its own
  // reasons, and both pages end on the host's state, its prediction of the
  // input included); a guest asks the host for a resync now (owed: its
  // deadline asks again, _checkResyncRequestDeadline).
  const _countOverdueAsk = (peer, oldest, now) => {
    const slot = peer.slot;
    let track = _inputAskOverdue[slot];
    if (!track || track.frame !== oldest) track = _inputAskOverdue[slot] = { frame: oldest, asks: 0, firstAt: now };
    track.asks++;
    const isHost = _playerSlot === 0;
    const step = window.KNCore.resyncRequest.overdueAskStep(
      isHost,
      track.asks,
      now - track.firstAt,
      INPUT_ASK_OVERDUE_ASKS,
      INPUT_ASK_OVERDUE_MS,
      isHost ? _escalationHeld(slot, oldest) : _resyncRequestInFlight,
    );
    if (step === 'wait') return;
    _syncLog(
      `INPUT-ASK-OVERDUE f=${_frameNum} slot=${slot} frame=${oldest} asks=${track.asks} ` +
        `ms=${Math.round(now - track.firstAt)} → ${step}`,
    );
    delete _inputAskOverdue[slot];
    _escalateLostInput(peer, step, now, oldest, true);
  };

  // A real input from `slot` that came past the rollback window and differs
  // from its prediction: overdue at once (overdueAskStep with both thresholds
  // met), logged.
  const _onPastWindowMismatch = (slot, frame) => {
    const peer = Object.values(_peers).find((p) => p.slot === slot);
    if (!peer) return;
    const now = performance.now();
    const isHost = _playerSlot === 0;
    const step = window.KNCore.resyncRequest.overdueAskStep(
      isHost,
      INPUT_ASK_OVERDUE_ASKS,
      INPUT_ASK_OVERDUE_MS,
      INPUT_ASK_OVERDUE_ASKS,
      INPUT_ASK_OVERDUE_MS,
      isHost ? _escalationHeld(slot, frame) : _resyncRequestInFlight,
    );
    _syncLog(`INPUT-PAST-WINDOW-MISMATCH f=${_frameNum} slot=${slot} frame=${frame} → ${step}`);
    if (step !== 'wait') _escalateLostInput(peer, step, now, frame);
  };

  // Reports carry immutable attempt identities. The XState actor rejects
  // results from a reset/replaced attempt and owns all retry/ack state.
  const _onEscalationTransfer = (attempts, sid, sent, frame = -1) => {
    for (const attempt of attempts || []) {
      if (sid !== null && sid !== attempt.sid) continue;
      _recovery.event(
        attempt,
        sent
          ? { type: 'delivered', attempt: attempt.sequence, now: performance.now(), before: frame - DELAY_FRAMES }
          : { type: 'failed', attempt: attempt.sequence, now: performance.now() },
      );
    }
  };
  const _escalationHeld = (slot, hole) => _recovery.held(slot, hole, _syncEnabled);
  const _forgetHolePushes = (slot) => _recovery.forgetHistory(slot);

  const _handleRecoveryCommand = ({ type, attempt, pushes, hole, firstFrame, budget, deliveredBefore, followUp }) => {
    const { slot, sid } = attempt;
    if (type === 'retry') {
      _syncLog(`INPUT-ASK-PUSH-AGAIN f=${_frameNum} slot=${slot} push=${pushes}/${OVERDUE_MAX_PUSHES}`);
      pushSyncState(sid, false, { escalation: [attempt] });
    } else if (type === 'settled') {
      // The frame of the state it settled on (deliveredBefore is that minus delay).
      const settledFrame = deliveredBefore >= 0 ? deliveredBefore + DELAY_FRAMES : -1;
      _syncLog(
        `INPUT-ASK-PUSH-SETTLED f=${_frameNum} slot=${slot} frame=${firstFrame} pushes=${pushes}` +
          (followUp ? ` kind=follow-up state=${settledFrame}` : ''),
      );
      // A later broadcast skipped this guest while it still owed this one:
      // unless the state it just settled on was taken at or after that
      // broadcast's frame, it is from before that hole. Push it afresh.
      const next = _recovery.followUp(attempt, performance.now(), settledFrame);
      if (next.kind === 'push') {
        _armEscalationClock();
        _syncLog(`INPUT-ASK-PUSH-FOLLOWUP f=${_frameNum} slot=${slot} id=${next.attempt.wireId}`);
        pushSyncState(sid, false, { escalation: [next.attempt] });
      } else if (next.kind === 'covered') {
        _syncLog(`INPUT-ASK-PUSH-FOLLOWUP-COVERED f=${_frameNum} slot=${slot} state=${next.frame}`);
      } else if (next.kind === 'budget') {
        _syncLog(
          `INPUT-ASK-PUSH-FOLLOWUP-BUDGET f=${_frameNum} slot=${slot}: room capture budget spent ` +
            `(used=${next.used} limit=${next.limit}); left to its own resync`,
        );
      }
    } else if (type === 'ended') {
      const target = _peers[sid];
      _syncLog(
        `INPUT-ASK-PUSH-ENDED f=${_frameNum} slot=${slot}: ${!target ? 'no entry' : target.reconnecting ? 'reconnecting' : 'phantom'}, its own resync supersedes the push`,
      );
    } else if (type === 'budget-exhausted') {
      _syncLog(
        `INPUT-ASK-SOURCE-BUDGET f=${_frameNum} slot=${slot}: ${budget.scope} capture budget exhausted (used=${budget.used} limit=${budget.limit} windowMs=30000)`,
      );
      KNEvent('desync', 'Recovery requests exceeded the capture budget', {
        budget,
        slot,
        hole,
        kind: 'input-ask-source-budget',
      });
      _config?.onToast?.(`P${slot + 1} could not recover within the capture budget and was dropped`);
      hardDisconnectPeer(sid, { tell: 'desync' });
    } else if (type === 'drop') {
      _syncLog(
        `INPUT-ASK-PUSH-GAVEUP f=${_frameNum} slot=${slot} pushes=${pushes}: recovery was not acknowledged — dropping the player`,
      );
      KNEvent('desync', 'A pushed state was never acknowledged: player dropped', {
        slot,
        pushes,
        hole,
        kind: 'input-ask-push-giveup',
      });
      const name = _knownPlayers[sid]?.playerName || `P${slot + 1}`;
      _config?.onToast?.(`${name} could not be brought back in sync and was dropped`);
      hardDisconnectPeer(sid, { tell: 'desync' });
    }
  };

  const _escalateLostInput = (peer, step, now, hole, atOverdue = false) => {
    const slot = peer.slot;
    if (step === 'push') {
      if (_hostReconnectDebts.has(slot) && _hostReconnectBlocksNativeCapture()) return;
      // Only the server roster supplies the budget identity. A peer's connection
      // key changes on reconnect and peer-supplied fields cannot buy a new budget.
      const recipients = _syncTargetsFor(null).map(({ sid, peer: target }) => ({
        sid,
        slot: target.slot,
        connection: target,
        playerId: _knownPlayers[sid]?.persistentId,
      }));
      const attempts = _recovery.begin(slot, hole, recipients, _frameNum, now, _syncEnabled);
      if (!attempts.length) return;
      _armEscalationClock();
      _syncLog(`INPUT-ASK-PUSH f=${_frameNum} slot=${slot} hole=${hole}`);
      if (atOverdue && typeof _startOwnerRepair === 'function') {
        if (_startOwnerRepair(peer, hole, attempts, now)) return;
        if (_normalOwnerMode()) _syncLog(`OWNER-INPUT-PROOF-FALLBACK unverified reason=ineligible f=${_frameNum}`);
      }
      pushSyncState(null, false, { escalation: attempts });
      return;
    }
    const hostDc = Object.values(_peers).find((p) => p.slot === 0)?.dc;
    if (hostDc?.readyState !== 'open') return;
    _clearSyncTarget();
    const requestId = _beginResyncRequest();
    try {
      _sendResyncRequest(hostDc, requestId, 'sync-request-full');
    } catch (e) {
      _resyncRequestInFlight = false;
      _syncLog(`INPUT-ASK-OVERDUE resync request send failed: ${e}`);
    }
  };

  const _checkOverduePushes = () => {
    if (_playerSlot !== 0) return;
    const now = performance.now();
    if (_recovery.publication?.holding()) _recovery.publication.tick(_syncQueueEpoch, now);
    for (const attempt of _recovery.entries()) {
      const target = _peers[attempt.sid];
      _recovery.event(attempt, {
        type: 'tick',
        now,
        away: !target || !!target.reconnecting || !!_peerPhantom[attempt.slot],
        chainProgress: _syncChainMovedAt[attempt.sid] ?? 0,
      });
    }
  };

  const ESCALATION_CLOCK_INTERVAL_MS = 100;
  let _stopEscalationClock = null;
  const _cancelEscalationClock = () => {
    const stop = _stopEscalationClock;
    _stopEscalationClock = null;
    stop?.();
  };
  const _armEscalationClock = () => {
    if (_stopEscalationClock) return;
    let lastWake = performance.now();
    let blockedSince = null;
    const stop = window.KNCore.startEvery(() => {
      if (_stopEscalationClock !== stop) return;
      if (_phase !== PHASE_RUNNING || (!_recovery.entries().length && !_recovery.publication?.holding())) {
        _cancelEscalationClock();
        return;
      }
      const now = performance.now();
      const previousWake = lastWake;
      lastWake = now;
      if (_checkpoint?.blocksInput || (_config?.matchReturn && !_config.matchReturn.playing)) {
        blockedSince ??= previousWake;
        return;
      }
      // A late wake measures a suspended browser independently of frame ticks.
      // Hidden pages can handle acknowledgements between throttled wakeups.
      const gap = _foregroundRecoveryGap(blockedSince ?? previousWake, now);
      blockedSince = null;
      try {
        if (gap >= LOCAL_FREEZE_CREDIT_MS) {
          _recovery.freeze(gap, now);
          for (const sid in _syncChainMovedAt) _syncChainMovedAt[sid] = Math.min(now, _syncChainMovedAt[sid] + gap);
        }
        _checkOverduePushes();
      } catch (error) {
        _syncLog(`recovery deadline wake failed: ${error}`);
      }
    }, ESCALATION_CLOCK_INTERVAL_MS);
    _stopEscalationClock = stop;
  };

  // RESEND lines are throttled to one a second per peer, with the count they
  // cover. The rest of a burst is logged once no ask has come for a second.
  const _flushResendLogs = () => {
    let now = 0;
    for (const slot in _resendLog) {
      const log = _resendLog[slot];
      if (log.count === 0) continue;
      now ||= performance.now();
      if (now - log.lastAt < INPUT_OOR_LOG_EVERY_MS) continue;
      _syncLog(`RESEND f=${_frameNum} slot=${slot} count=${log.count} (the rest of the last burst)`);
      log.at = now;
      log.count = 0;
    }
  };

  // The switch from the unreliable input channel to the reliable one, on
  // either trigger: the DC health monitor (DC-FALLBACK reason=buffer,
  // reason=ack-stale) or the unreliable channel closing (reason=rb-dc-close).
  // From the next tick on, packets carry their own frame's input alone and
  // the redundancy history is trimmed to nothing, so an input lost on the
  // unreliable channel just before the switch, and not acked, would be sent
  // by nothing: the peer stalled on the hole until it asked for it
  // (RB-INPUT-ASK), or before that until its 5 s deadline
  // (specs/input_transport.qnt, unackedInputsAreSentAgainAtTheSwitch). So
  // every input after each peer's ack goes out again now, on the reliable
  // channel, ahead of the next tick's packet. They come from the inputs this
  // page keeps, not from the history, which holds only the newest
  // RB_INPUT_HISTORY_MAX: a stuck channel can leave more than that unacked.
  // Which frames is KNCore.framesToSendAgain (web/src/input-resend.ts,
  // proved), up to the newest input this page has made: a switch between
  // ticks (rb-dc-close, `rb-transport:`) comes after _frameNum has moved on
  // and before that frame's input is made, and capping from it would cut
  // the oldest frame in range for one that does not exist. A frame the peer
  // already holds is dropped there as a duplicate. One send per frame, no wait.
  const RB_RESEND_AT_SWITCH_MAX = 120;
  const _keepReliableInputs = (peer, from, upTo, ack) => {
    const kept = _resendAtSwitch[peer.slot];
    if (kept) {
      kept.from = Math.min(kept.from, from);
      kept.upTo = Math.max(kept.upTo, upTo);
    } else {
      _resendAtSwitch[peer.slot] = { from, upTo, ack };
    }
  };
  const _effectivePeerTransport = (peer) => peer?.rbTransport || _rbTransport;
  const _resendUnackedToPeer = (sid, peer) => {
    if (!peer || peer.synthetic === true || peer.slot === null || peer.slot === undefined) return;
    if (_isPeerPendingLateJoin(sid, peer) || peer.dc?.readyState !== 'open') return;
    const newest = Object.prototype.hasOwnProperty.call(_localInputs, _frameNum) ? _frameNum : _frameNum - 1;
    const ack = peer.lastAckFromPeer ?? -1;
    const frames = window.KNCore.framesToSendAgain(ack, newest, RB_RESEND_AT_SWITCH_MAX);
    if (frames.length > 0) _keepReliableInputs(peer, frames[0], frames.at(-1), ack);
    _sendResendAtSwitch(peer);
  };
  // M5: Switch a single peer to the reliable channel without downgrading healthy
  // peers in 3P/4P meshes.
  const _switchPeerInputsToReliable = (sid, peer, reason) => {
    if (!peer || peer.rbTransport === 'reliable') return;
    peer.rbTransport = 'reliable';
    _syncLog(
      `DC-FALLBACK: switched slot=${peer.slot} sid=${sid} to reliable DC (${reason}) — other peers keep ${_rbTransport}`,
    );
    _resendUnackedToPeer(sid, peer);
  };
  const _switchInputsToReliable = (reason) => {
    _rbTransport = 'reliable';
    _syncLog(`DC-FALLBACK: switched all peers to reliable DC (${reason}) — inputs now via primary channel`);
    for (const [sid, peer] of Object.entries(_peers)) {
      if (peer.rbTransport === 'reliable') {
        _sendResendAtSwitch(peer);
        continue;
      }
      peer.rbTransport = 'reliable';
      _resendUnackedToPeer(sid, peer);
    }
  };
  // Sends the frames of the switch's resend not sent yet, oldest first. A
  // send can throw partway (the channel's buffer is full): the frames from
  // there on stay kept, and each tick sends them again before its own
  // packet until all are sent or the peer is reset (resetPeerState, I2).
  // Every kept frame, not only those after the peer's ack: on the reliable
  // channel a packet carries its own frame alone, so the ack can pass a
  // frame the peer is missing (specs/input_transport.qnt, RETRY_UNSENT,
  // resendFailsPartwayTest).
  const _sendResendAtSwitch = (peer) => {
    const kept = _resendAtSwitch[peer.slot];
    if (!kept || peer.dc?.readyState !== 'open') return;
    const start = kept.from;
    let count = 0;
    try {
      const end = Math.min(kept.upTo, kept.from + RB_RESEND_AT_SWITCH_MAX - 1);
      while (kept.from <= end) {
        const input = _localInputs[kept.from];
        if (input !== undefined) {
          peer.dc.send(KNShared.encodeInput(kept.from, input, peer.lastFrameFromPeer ?? -1).buffer);
          peer.dc._knInputSend = { frame: kept.from, input, at: performance.now() };
          _confirmAuthoredOwnerInput(kept.from);
          count++;
        }
        kept.from++;
      }
      if (kept.from > kept.upTo) delete _resendAtSwitch[peer.slot];
    } catch (err) {
      // Once per frame it stopped at: a full buffer can throw tick after tick.
      if (kept.stoppedAt !== kept.from) {
        kept.stoppedAt = kept.from;
        _syncLog(
          `DC-FALLBACK resend stopped slot=${peer.slot} at frame=${kept.from} upTo=${kept.upTo}: ${err} — the rest goes next tick`,
        );
      }
    }
    if (count > 0) {
      _syncLog(`DC-FALLBACK resent slot=${peer.slot} ack=${kept.ack} frames=${start}..${kept.from - 1} count=${count}`);
    }
  };

  // -- Audio (delegated to kn-audio.js / window.KNAudio) --
  // Canvas hash checks only run after reconnect events — during steady-state
  // gameplay, trust AI DMA determinism. GPU rendering differences between platforms
  // cause false-positive canvas mismatches that trigger unnecessary resyncs.
  let _peers = {}; // remoteSid -> PeerState
  let _knownPlayers = {}; // socketId -> {slot, playerName}

  // ── Boot phase enum ──────────────────────────────────────────────────
  // Linear progression replacing individual boolean flags. Integer ordering
  // lets guards use >= comparisons: "at least this far along".
  const PHASE_IDLE = 0;
  const PHASE_GAME_STARTED = 1; // startGameSequence() called
  const PHASE_EMU_READY = 2; // WASM core + Module available
  const PHASE_SYNCING = 3; // initial state sync in progress
  const PHASE_LOCKSTEP_READY = 4; // state loaded, ready for tick loop
  const PHASE_RUNNING = 5; // tick loop active
  const PHASE_STOPPED = 6; // tick loop stopped (game ended)
  let _phase = PHASE_IDLE;

  // ── Runtime sub-state enum ───────────────────────────────────────────
  // Mutually exclusive conditions during PHASE_RUNNING. Only one can be
  // active — if two booleans are ever set simultaneously, that's a bug.
  const RUN_NORMAL = 'normal';
  const RUN_PACING = 'pacing'; // frame advantage cap throttling
  const RUN_RB_STALL = 'rollback-stall'; // rollback engine waiting for peer
  const RUN_LATE_JOIN_PAUSE = 'late-join-pause'; // diagnostic name for the admission hold
  const RUN_AWAITING_RESYNC = 'awaiting-resync'; // guest waiting for state
  let _runSubstate = RUN_NORMAL;
  // A catch-up from a host state behind this guest (_startCatchUp).
  let _catchUpTo = -1; // the frame a catch-up runs to; -1 = none
  let _catchUpHoleSince = 0; // when the slice first found the hole it waits on; 0 = none
  let _catchUpFrom = -1;
  let _catchUpStartedAt = 0;
  let _catchUpWorkMs = 0;
  let _catchUpSlices = 0;
  let _catchUpSendsReliable = 0; // diagnostic: input packets sent per tick while catching up
  let _catchUpSendsUnreliable = 0;
  let _catchUpWaits = 0; // holes it waited on

  // Legacy booleans — still the source of truth until fully migrated.
  // Each is set alongside _phase during the transition period.
  let _sessionId = 0; // incremented on each init() to invalidate stale timers
  let _romWaitInterval = null; // setInterval ID for guest ROM-wait polling
  let _p1KeyMap = null;
  const _heldKeys = new Set();

  const _syncRequestCooldowns = new Map();
  const _SYNC_REQUEST_COOLDOWN_MS = 5000;

  // Lockstep state
  let _lockstepReadyPeers = {}; // remoteSid -> true when peer signals lockstep-ready
  // Slots of the players who had loaded when this page began the initial
  // state sync. The ready barrier waits for these and nobody else; a player
  // who appears later is held as a late joiner (KNCore.heldAsLateJoiner).
  let _startCohortSlots = null;
  let _startWaitRttLogged = false;
  let _guestStateBytes = null; // decompressed state bytes to load
  let _guestStateKind = 'savestate'; // 'savestate' or 'kn-sync'
  let _lockstepStartStateKind = 'savestate'; // state kind that launched the current lockstep run
  let _guestStateHiddenWords = null; // host-side hidden state sidecar for startup
  let _guestStateAudioFifo = null; // host-side AI FIFO sidecar; kn-sync does not carry it
  let _guestStateHle = null; // optional host RSP HLE sidecar; kn-sync does not carry it
  let _guestStateSaveRam = null; // host's cartridge save memory; no state format carries it
  let _guestStateCapturedLocally = false; // host already sits at this paused state
  let _frameNum = 0; // current logical frame number
  let _funnelMilestoneSent = false; // P0-1 funnel: fire milestone_reached once per session
  let _localInputs = {}; // frame -> input object
  let _remoteInputs = {}; // slot -> {frame -> input object} (nested for multi-peer)
  // ── Input audit (Option G) ─────────────────────────────────────────
  // Delta-encoded log of inputs. A record is made ONLY when the input
  // differs from the previous one on its stream: s='L' for this peer's own
  // inputs, s=<slot> for inputs received from that peer. Both peers run
  // identical encoding logic, so if their input histories are truly
  // equivalent, their records are byte-identical and trivially comparable.
  //
  // Format: { seq, s, f, b, lx, ly, cx, cy } — "f" is the frame at which
  // the input CHANGED to these values (it remains this value until the
  // stream's next record).
  //
  // Streamed: records wait in _auditPending until a session-log flush is
  // acked past their seq, so each flush carries only new records instead of
  // the whole match. _auditEpoch changes on every reset, like the sync-log
  // ring's epoch, so the server never dedupes a new run's records against
  // an old one's.
  const AUDIT_PENDING_MAX = 20000; // unacked records kept, newest win
  const AUDIT_FLUSH_MAX = 5000; // records per flush
  let _auditPending = [];
  let _auditSeq = 0;
  let _auditAckedSeq = -1;
  let _auditEpoch = KNShared.genEpoch();
  const _auditLastLocal = { b: null, lx: null, ly: null, cx: null, cy: null };
  const _auditLastRemote = {}; // slot -> last-value object
  const _inputButtons = (x) => (x?.buttons !== undefined ? x.buttons : x?.b);
  const _inputEq = (a, b) =>
    !!a &&
    !!b &&
    _inputButtons(a) === _inputButtons(b) &&
    a.lx === b.lx &&
    a.ly === b.ly &&
    a.cx === b.cx &&
    a.cy === b.cy;
  const _cloneInput = (input) => ({
    buttons: input?.buttons | 0,
    lx: input?.lx | 0,
    ly: input?.ly | 0,
    cx: input?.cx | 0,
    cy: input?.cy | 0,
  });
  const _resetInputAudit = () => {
    _auditPending = [];
    _auditSeq = 0;
    _auditAckedSeq = -1;
    _auditEpoch = KNShared.genEpoch();
    _auditLastLocal.b = null;
    _auditLastLocal.lx = null;
    _auditLastLocal.ly = null;
    _auditLastLocal.cx = null;
    _auditLastLocal.cy = null;
    for (const slot of Object.keys(_auditLastRemote)) delete _auditLastRemote[slot];
  };
  const _auditPush = (stream, frame, input, last) => {
    _auditPending.push({
      seq: _auditSeq++,
      s: stream,
      f: frame | 0,
      b: input.buttons | 0,
      lx: input.lx | 0,
      ly: input.ly | 0,
      cx: input.cx | 0,
      cy: input.cy | 0,
    });
    if (_auditPending.length > AUDIT_PENDING_MAX) _auditPending.splice(0, _auditPending.length - AUDIT_PENDING_MAX);
    if (!last) return;
    last.b = input.buttons;
    last.lx = input.lx;
    last.ly = input.ly;
    last.cx = input.cx;
    last.cy = input.cy;
  };
  const _auditRecordLocal = (frame, input) => {
    if (_inputEq(input, _auditLastLocal)) return;
    _auditPush('L', frame, input, _auditLastLocal);
    if (input.buttons || input.lx || input.ly || input.cx || input.cy) {
      _syncLog(
        `LOCAL-INPUT slot=${_playerSlot} f=${frame} b=${input.buttons} lx=${input.lx} ly=${input.ly} cx=${input.cx} cy=${input.cy}`,
      );
    }
  };
  const _auditRecordRemote = (slot, frame, input) => {
    const last = (_auditLastRemote[slot] ??= { frame: -1 });
    if (frame < last.frame) {
      // A backfill belongs at its own frame. Leave the current delta baseline
      // alone and restore the following frame if this late value changes it.
      _auditPush(slot, frame, input, null);
      const next = _remoteInputs[slot]?.[frame + 1];
      if (next && next !== KNShared.ZERO_INPUT && !_inputEq(input, next)) _auditPush(slot, frame + 1, next, null);
      return;
    }
    const gap = frame > last.frame + 1;
    last.frame = frame;
    if (gap || !_inputEq(input, last)) _auditPush(slot, frame, input, last);
  };
  let _peerInputStarted = {}; // slot -> true once first input received (survives buffer drain)
  let _activeRoster = null; // Set<number> of active slots — host-authoritative, null until first roster
  let _lastControllerPresentMask = -1;
  let _lastControllerPresentMaskModule = null;
  // The controller-present mask by frame for the running match: a roster's
  // mask takes effect at its roster frame + MASK_LEAD on every page, and each
  // frame stepped (forward, replay, catch-up) runs with the mask filed for it
  // (KNCore.controllerMask; specs/controller_mask.qnt). Not per-peer state:
  // started with the match, stopped with the engine.
  const _maskSchedule = window.KNCore.controllerMask.createMaskSchedule();
  let _maskFrameMismatchLogged = false;
  // One rule per match, the host's (specs/controller_mask.qnt, VERSIONED):
  // scheduled only while every player page in it can; a page from before the
  // scheduled rule applies each roster at once, and a match it is in runs on
  // that rule for good. Host: the match is still scheduled. Guest: this page
  // has not fallen back yet. True at a match's start.
  let _maskMatchScheduled = true;
  // Guest: the roster frame the host's last `roster-mask:` named (it comes
  // just before the roster it announces), or -1.
  let _maskAnnouncedFrame = -1;
  // Host: the frame of the last roster it sent (the one its resend carries).
  let _lastBroadcastRosterFrame = -1;
  // Which player pages said they can run the scheduled rule, by peer key: in
  // lockstep-ready's caps (starters) or request-late-join's (late joiners).
  // Each admission writes its own entry again; a page with none is old.
  const _maskCapablePeers = new Map();
  const MENU_START_BARRIER_SETTLE_MS = 500;
  let _menuStartBarrierReleased = false;
  let _menuStartLocalReady = false;
  let _menuStartLocalScene = 0;
  let _menuStartReleaseAt = 0;
  let _menuStartReadyPeers = {}; // slot -> { frame, scene }
  let _menuStartReadyLastBroadcast = 0;
  const INITIAL_SMASH_TITLE_TIMEOUT_MS = 60000;
  const INITIAL_SMASH_TITLE_SETTLE_FRAMES = 30;
  const INITIAL_SMASH_MENU_FALLBACK_MS = 8000;
  const INITIAL_SMASH_MENU_SETTLE_MS = 500;
  const INITIAL_SMASH_FALLBACK_SCENES = new Set([55]);
  const INITIAL_SMASH_CONFIRM_SCENES = new Set([55]);
  const INITIAL_SMASH_CONFIRM_AFTER_MS = 2500;
  const INITIAL_SMASH_CONFIRM_INTERVAL_MS = 1200;
  const INITIAL_SMASH_CONFIRM_HOLD_MS = 90;
  const INITIAL_SMASH_CONFIRM_INPUT = Object.freeze({ buttons: (1 << 0) | (1 << 3), lx: 0, ly: 0, cx: 0, cy: 0 });
  // Remix title/menu startup must avoid the RetroArch RASTATE load path:
  // reloading that savestate can strand Remix on its yellow/thread-interrupt
  // screen. Use the C-level snapshot plus hidden-state sidecar instead.
  const REMIX_INITIAL_SYNC_USE_KN_SYNC = true;
  let _lateJoin = false; // true when joining a game already in progress
  // Admission owns the hold. Frame execution only reads whether it is active.
  let _lateJoinPausedAt = null;
  let _stopLateJoinGuestPause = null;
  const LATE_JOIN_GUEST_PAUSE_TIMEOUT_MS = 20000;
  // Joiner: its channel to the host closed while it waited for the state or
  // loaded it. The host ends the serve when that channel goes (resetPeerState)
  // and runs on, but a state already sent still arrives and is loaded: the
  // joiner would be made a player frames behind the host. Once it has loaded
  // and its channel to the host is open it asks for a full resync instead
  // (specs/late_join_pause.qnt, aJoinerIsNotMadeAPlayerBehindTheHost).
  // The marker stays until a state from the host is applied
  // (applySyncState): a request can go unanswered (the host's rate limit, a
  // failed capture, a lost answer), and its deadline then asks again.
  // resetPeerState for the host does not clear it: the late-join load and the
  // reconnect path both reset the host's peer state just as the resync is
  // needed most.
  let _lateJoinLostHost = false;
  // Asks for that resync since the marker was set. Bound: at most
  // LATE_JOIN_LOST_HOST_MAX_ASKS requests, each ended by its answer or by
  // RESYNC_REQUEST_TIMEOUT_MS (8 s, longer than the host's 5 s rate limit);
  // after the last one goes unanswered the joiner gives up, visibly
  // (LATE-JOIN-LOST-HOST-GIVEUP), and asks no more.
  let _lateJoinLostHostAsks = 0;
  const LATE_JOIN_LOST_HOST_MAX_ASKS = 3;
  const _lateJoinReadyHandled = new Set(); // senderSid values already resumed
  // Host: the joiners being served, sid -> the id of that serve. The pause
  // belongs to them: it ends when none is left, and a serve's timer acts only
  // while its own serve is still the one on record
  // (specs/late_join_pause.qnt).
  const _lateJoinServing = new Map();
  const _lateJoinStateSent = new Map(); // sid -> current emitted serve identity, not delivery proof
  let _lateJoinServeSeq = 0;
  const _pendingLateJoinReadySids = new Set(); // ready arrived before host DC opened
  const _pendingLateJoinPeerSids = new Set(); // running-phase players not active until late-join-ready
  const _pendingLateJoinPeerSlots = new Set(); // same gate, indexed by slot for non-host roster updates
  const LATE_JOIN_ACTIVATION_GRACE_FRAMES = 45; // let an activated joiner send first phase/input packets
  const LATE_JOIN_INPUT_BOOTSTRAP_FRAMES = 24; // deterministic zero-input ramp after roster activation
  let _lateJoinActivatedAtFrame = {}; // slot -> local frame where pending gate was lifted
  let _lateJoinInputBootstrapUntilFrame = -1;
  let _lateJoinSeededInputFrames = {}; // slot -> Set<frame> seeded as deterministic late-join zeros
  let _lateJoinReadyRetryTimer = null;
  // Joiner, on the scheduled rule: its own input is neutral until it has
  // heard the host's roster that admits it, and below that roster's frame +
  // MASK_LEAD (KNCore.lateJoinInput.joinerHoldsOwnInput). {stateFrame,
  // rosterFrame} (-1 until heard), or null.
  let _joinHold = null;
  const JOIN_HOLD_LEAD = window.KNCore.controllerMask.MASK_LEAD;
  // The join rule of this match is the scheduled roster rule (one per match,
  // the host's). On the host, the roster it is about to broadcast stays
  // scheduled only if every player page in it can.
  const _joinRuleScheduled = () => {
    if (!_maskMatchScheduled || !_maskSchedule.active()) return false;
    if (_playerSlot !== 0) return true;
    const others = _hostRosterSlots().filter((slot) => slot !== _playerSlot);
    return window.KNCore.controllerMask.matchScheduled(true, others.map(_maskSlotCapable));
  };

  // Smash Remix ROM hashes (for game-specific RNG/settings sync).
  // Must match hashes in server/config/known_roms.json.
  const _SMASH_REMIX_HASHES = new Set([
    'S73855bdf5e8753c546a31e278dfe558c3eaa575b97752c1d95950d66b1161130', // v2.0.0
    'S7efec9e0983656bb0219a23c511cd1505a5f84d524e50ad4284dc1c7eb4d1403', // v2.0.1
  ]);
  const _isSmashRemix = () =>
    _config?.gameId === 'smash-remix' || KNState?.gameId === 'smash-remix' || _SMASH_REMIX_HASHES.has(_config?.romHash);

  const _getRuntimeFamily = () => {
    const ua = navigator.userAgent || '';
    const platform = navigator.platform || '';
    const isiOS = /iPhone|iPad|iPod/i.test(ua) || (platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    if (isiOS) return 'webkit-jsc';
    if (/Firefox/i.test(ua)) return 'firefox-spidermonkey';
    if (/Chrome|Chromium|CriOS|Edg|OPR/i.test(ua)) return 'chromium-v8';
    if (/Safari/i.test(ua)) return 'webkit-jsc';
    return 'unknown';
  };

  const _isSameRomEmulatorResume = () => {
    const ctx = window.KNEmulatorResumeContext;
    if (!ctx?.reused || !ctx?.sameRom) return false;
    return !ctx.romHash || !_config?.romHash || ctx.romHash === _config.romHash;
  };

  const _isValidPlayerSlot = (slot) => Number.isInteger(slot) && slot >= 0 && slot < 4;

  const _consumeLateJoinSeededInput = (slot, frame) => {
    const seeded = _lateJoinSeededInputFrames[slot];
    if (!seeded?.has(frame)) return false;
    seeded.delete(frame);
    if (seeded.size === 0) delete _lateJoinSeededInputFrames[slot];
    return true;
  };

  const _seedLateJoinZeroInput = (slot, frame) => {
    if (!_isValidPlayerSlot(slot) || slot === _playerSlot || frame < 0) return false;
    if (!_remoteInputs[slot]) _remoteInputs[slot] = {};
    if (_remoteInputs[slot][frame] !== undefined) return false;
    _remoteInputs[slot][frame] = KNShared.ZERO_INPUT;
    if (!_lateJoinSeededInputFrames[slot]) _lateJoinSeededInputFrames[slot] = new Set();
    _lateJoinSeededInputFrames[slot].add(frame);
    if (_useCRollback) {
      _pendingCInputs.push({
        slot,
        seeded: true,
        frame,
        buttons: 0,
        lx: 0,
        ly: 0,
        cx: 0,
        cy: 0,
      });
    }
    return true;
  };

  const _lateJoinBootstrapSlots = (extraSlots = []) => {
    const slots = new Set();
    const add = (slot) => {
      if (_isValidPlayerSlot(slot)) slots.add(slot);
    };
    if (_activeRoster) {
      for (const slot of _activeRoster) add(slot);
    }
    for (const slot of extraSlots) add(slot);
    for (const info of Object.values(_knownPlayers)) add(info?.slot);
    for (const peer of Object.values(_peers)) add(peer?.slot);
    add(_playerSlot);
    return [...slots].filter((slot) => slot !== _playerSlot);
  };

  // The old Remix bootstrap: a neutral window of this page's own input and
  // neutral placeholders for the others, from the frame this page is on.
  // Only in a Remix match on the immediate rule (a page from before the
  // scheduled rule is in it and runs it too). On the scheduled rule no page
  // holds or seeds anything for a join: the joiner holds its own input
  // (_joinHold) and gets the others' real inputs (the late-join input
  // bridge); web/src/late-join-input-rule.ts, specs/late_join_input_agreement.qnt.
  const _startLateJoinInputBootstrap = (reason = '', extraSlots = []) => {
    if (!window.KNCore.lateJoinInput.legacyBootstrap(_isSmashRemix(), _joinRuleScheduled())) return;
    if (!_isValidPlayerSlot(_playerSlot)) return;
    const startFrame = Math.max(0, _frameNum - DELAY_FRAMES - 2);
    const endFrame = _frameNum + Math.max(LATE_JOIN_INPUT_BOOTSTRAP_FRAMES, DELAY_FRAMES * 4);
    _lateJoinInputBootstrapUntilFrame = Math.max(_lateJoinInputBootstrapUntilFrame, endFrame + 1);

    const slots = _lateJoinBootstrapSlots(extraSlots);
    let seeded = 0;
    for (const slot of slots) {
      for (let f = startFrame; f <= endFrame; f++) {
        if (_seedLateJoinZeroInput(slot, f)) seeded++;
      }
    }

    _resetStrictMenuResends();
    _syncLog(
      `late-join input bootstrap: frames=${startFrame}-${endFrame} slots=[${slots.join(',')}] ` +
        `seeded=${seeded} suppressLocalUntil=${_lateJoinInputBootstrapUntilFrame}` +
        `${reason ? ` reason=${reason}` : ''}`,
    );
  };

  const _isPeerPendingLateJoin = (sid, peer = null) => {
    const resolvedPeer = peer || (sid ? _peers[sid] : null);
    if (resolvedPeer?.synthetic === true) return false;
    const slot = resolvedPeer?.slot ?? (sid ? _knownPlayers[sid]?.slot : null);
    return (
      (sid && _pendingLateJoinPeerSids.has(sid)) || (_isValidPlayerSlot(slot) && _pendingLateJoinPeerSlots.has(slot))
    );
  };

  const _markLateJoinActivated = (slot, reason = '') => {
    if (!_isValidPlayerSlot(slot)) return;
    _lateJoinActivatedAtFrame[slot] = _frameNum;
    _peerLastAdvanceTime[slot] = performance.now();
    _syncLog(`late-join activation grace: slot=${slot} f=${_frameNum}${reason ? ` reason=${reason}` : ''}`);
  };

  const _isLateJoinActivationGrace = (slot) => {
    const activatedAt = _lateJoinActivatedAtFrame[slot];
    return (
      _isValidPlayerSlot(slot) &&
      Number.isFinite(activatedAt) &&
      _frameNum >= activatedAt &&
      _frameNum - activatedAt < LATE_JOIN_ACTIVATION_GRACE_FRAMES
    );
  };

  const _slotAlreadyActive = (slot) =>
    _isValidPlayerSlot(slot) &&
    (slot === _playerSlot ||
      _activeRoster?.has(slot) ||
      !!_peerInputStarted[slot] ||
      _lastRemoteFramePerSlot[slot] !== undefined);

  // The input maps kept by peer slot that a peer's reset and a new input
  // timeline both clear (I2): one table, walked by both. A new map goes here.
  const _slotInputMaps = () => [
    _inputSettledBefore,
    _inputDroppedAheadUpTo,
    _awaitFirstInputAfterReset,
    _resendLog,
    _inputSettledAckBefore,
    _inputOorLog,
    _inputAskedAt,
    _inputAskOverdue,
    _resendAtSwitch,
  ];
  // A peer slot's input state. Both a reconnect (resetPeerState) and a player
  // held as a late joiner (_markPendingLateJoinPeer) start it clean (I2); each
  // clears its own state besides. The maps below are per-slot only, each
  // reset where the timeline it belongs to starts over: _remoteInputs and
  // _peerInputStarted by each reset site (a new match keeps a synthetic
  // peer's); the frame last heard from each peer and the late-join windows
  // by startLockstep (a new match restarts frames at 0) and stop().
  const _clearSlotInputState = (slot) => {
    _recovery.reset(slot);
    _keptSlotFirstInputAt.delete(slot);
    for (const map of _slotInputMaps()) delete map[slot];
    delete _remoteInputs[slot];
    delete _peerInputStarted[slot];
    delete _lastRemoteFramePerSlot[slot];
    delete _lateJoinActivatedAtFrame[slot];
    delete _lateJoinSeededInputFrames[slot];
  };
  // Every slot's entry in the table, when the input timeline starts over (a
  // new match, stop).
  const _resetInputMaps = () => {
    window.VirtualGamepad?.clearBufferedButtons();
    _cancelEscalationClock();
    _recovery.resetAll();
    _keptSlotFirstInputAt.clear();
    _corePhantomHistory.clear();
    if (typeof _ownerRepair !== 'undefined') _ownerRepair = null;
    if (typeof _authoredOwnerInputs !== 'undefined') _authoredOwnerInputs.clear();
    for (const map of _slotInputMaps()) for (const slot in map) delete map[slot];
  };

  const _markPendingLateJoinPeer = (sid, slot, reason = '') => {
    if (!sid || !_isValidPlayerSlot(slot)) return;
    const wasPending = _pendingLateJoinPeerSids.has(sid) || _pendingLateJoinPeerSlots.has(slot);
    _pendingLateJoinPeerSids.add(sid);
    _pendingLateJoinPeerSlots.add(slot);
    _clearSlotInputState(slot);
    delete _menuStartReadyPeers[slot];
    for (let i = _pendingCInputs.length - 1; i >= 0; i--) {
      if (_pendingCInputs[i].slot === slot) _pendingCInputs.splice(i, 1);
    }
    if (!wasPending) _syncLog(`late-join pending: sid=${sid} slot=${slot}${reason ? ` reason=${reason}` : ''}`);
  };

  const _clearPendingLateJoinPeer = (sid, slot, reason = '', opts = {}) => {
    let cleared = false;
    if (sid && _pendingLateJoinPeerSids.delete(sid)) cleared = true;
    if (_isValidPlayerSlot(slot) && _pendingLateJoinPeerSlots.delete(slot)) cleared = true;
    if (cleared) {
      _syncLog(
        `late-join activated/cleared: sid=${sid || 'unknown'} slot=${slot ?? 'unknown'}${reason ? ` reason=${reason}` : ''}`,
      );
      if (opts.activate) {
        _markLateJoinActivated(slot, reason);
        _startLateJoinInputBootstrap(reason, [slot]);
      }
    }
  };

  const _clearPendingLateJoinRosterSlots = (slots, reason = '') => {
    const slotSet = new Set(slots.filter(_isValidPlayerSlot));
    for (const [sid, peer] of Object.entries(_peers)) {
      if (slotSet.has(peer?.slot)) _clearPendingLateJoinPeer(sid, peer.slot, reason, { activate: true });
    }
    for (const slot of slotSet) {
      if (_pendingLateJoinPeerSlots.has(slot)) _clearPendingLateJoinPeer(null, slot, reason, { activate: true });
    }
  };

  const _dropPendingLateJoinPeersMissingFromRoster = (players) => {
    const liveSids = new Set(
      Object.values(players)
        .map((p) => _peerKey(p.socketId))
        .filter(Boolean),
    );
    const liveSlots = new Set(
      Object.values(players)
        .map((p) => p.slot)
        .filter(_isValidPlayerSlot),
    );
    for (const sid of [..._pendingLateJoinPeerSids]) {
      if (!liveSids.has(sid)) _clearPendingLateJoinPeer(sid, _knownPlayers[sid]?.slot, 'users-updated missing sid');
    }
    for (const slot of [..._pendingLateJoinPeerSlots]) {
      if (!liveSlots.has(slot)) _clearPendingLateJoinPeer(null, slot, 'users-updated missing slot');
    }
  };

  const _controllerPresentMask = () => {
    const slots = new Set();
    const addSlot = (slot) => {
      if (Number.isInteger(slot) && slot >= 0 && slot < 4) slots.add(slot);
    };

    // Demo mode: count synthetic peers as real controllers so SSB64 sees
    // them as "plugged in" and processes their inputs (CSS cursor, in-game
    // movement). In normal multiplayer, synthetic peers are excluded
    // because they don't represent a physical opponent.
    const includeSynthetic = _demoMode === true;

    if (_activeRoster) {
      const syntheticSlots = new Set(
        Object.values(_peers)
          .filter((peer) => peer?.synthetic === true)
          .map((peer) => peer.slot),
      );
      for (const slot of _activeRoster) {
        if (includeSynthetic || !syntheticSlots.has(slot)) addSlot(slot);
      }
    } else {
      addSlot(_playerSlot);
      for (const [sid, info] of Object.entries(_knownPlayers)) {
        if (!includeSynthetic && _peers[sid]?.synthetic === true) continue;
        if (!_isPeerPendingLateJoin(sid)) addSlot(info?.slot);
      }
      for (const [sid, peer] of Object.entries(_peers)) {
        if (!includeSynthetic && peer?.synthetic === true) continue;
        if (_isPeerPendingLateJoin(sid, peer)) continue;
        if (!peer?._intentionalLeave) addSlot(peer?.slot);
      }
    }
    addSlot(_playerSlot);

    let mask = 0;
    for (const slot of slots) mask |= 1 << slot;
    return mask & 0x0f;
  };

  // Set the core's mask. `frame` is the frame it takes effect at (-1: before
  // the match, when the host's state carries what the boot frames did).
  const _setCoreControllerMask = (mask, reason, frame) => {
    const mod = window.EJS_emulator?.gameManager?.Module;
    if (!mod?._kn_set_controller_present_mask) return;
    if (!mask) return;
    if (mod === _lastControllerPresentMaskModule && mask === _lastControllerPresentMask) return;
    _lastControllerPresentMaskModule = mod;
    _lastControllerPresentMask = mask;
    mod._kn_set_controller_present_mask(mask);
    _syncLog(`controller present mask (${reason}): 0x${mask.toString(16)}${frame >= 0 ? ` f=${frame}` : ''}`);
  };

  // Before the match runs, the mask follows what this page knows at once.
  // Once it runs, the schedule decides: the core is set to the mask of the
  // frame about to run, and nothing heard mid-match changes it directly.
  const _applyControllerPresentMask = (reason = 'tick') => {
    if (_maskSchedule.active()) {
      _setCoreControllerMask(_maskSchedule.maskAt(_frameNum), reason, _frameNum);
      return;
    }
    _setCoreControllerMask(_controllerPresentMask(), reason, -1);
  };

  // The mask of a roster: its slots, less synthetic peers outside the demo.
  // The page's own slot is not added: every page computes the same mask.
  const _rosterControllerMask = (slots) => {
    const leaveOut =
      _demoMode === true
        ? []
        : Object.values(_peers)
            .filter((peer) => peer?.synthetic === true)
            .map((peer) => peer.slot);
    return window.KNCore.controllerMask.rosterMask(slots, leaveOut);
  };

  // A guest heard a roster after it had run frames the change covers, with
  // another mask: those frames ran differently from the other pages', and
  // the core has no way to run them again from here. The change is filed at
  // its agreed frame all the same; the host's state puts this page back on
  // the frames everyone ran (a catch-up runs them with the filed masks).
  const _askHostStateAfterLateRoster = (filed, mask, reason) => {
    const frontier = _maskSchedule.frontier();
    _syncLog(
      `ROSTER-MASK-LATE (${reason}) f=${_frameNum}: frames ${filed.from}..${frontier - 1} ran with ` +
        `0x${filed.maskBefore.toString(16)}, not 0x${mask.toString(16)}; asking the host for its state`,
    );
    KNEvent('desync', `roster heard late f=${_frameNum}`, {
      kind: 'roster-mask-late',
      from: filed.from,
      frontier,
      frame: _frameNum,
    });
    _askHostStateForLateRoster('ROSTER-MASK-LATE', 'roster mask late');
  };

  // A guest asks the host for its state after a roster it heard too late to
  // run the frames it covers again itself; the state is run on with what the
  // roster filed (the masks, a removed player's cut).
  const _askHostStateForLateRoster = (tag, why) => {
    if (_playerSlot === 0) return;
    if (_resyncRequestInFlight) {
      _syncLog(`${tag}: a resync request is out already; its state is run on with what the roster filed`);
      return;
    }
    _clearSyncTarget();
    const hostDc = Object.values(_peers).find((p) => p.slot === 0)?.dc;
    if (hostDc?.readyState === 'open') {
      try {
        _sendResyncRequest(hostDc, _beginResyncRequest(), 'sync-request-full');
        return;
      } catch (e) {
        _resyncRequestInFlight = false;
        _syncLog(`${tag} resync request send failed: ${e}`);
      }
    }
    _requestSocketFullResync(why);
  };

  // A roster heard from the host (specs/late_join_input_agreement.qnt):
  //  - the joiner: the first one that lists it, from its state's frame on,
  //    fixes where its own input hold ends (rosterFrame + JOIN_HOLD_LEAD);
  //  - a guest, on the scheduled rule, that hears a roster admit a player
  //    after it has run a tag of that player at or past the joiner's hold:
  //    it ran that tag as absent, where the joiner may have sent a real
  //    input, and takes the host's state (KNCore.lateJoinInput.admittedLate).
  const _noteJoinRoster = (rosterFrame, slots, addedSlots, scheduled) => {
    if (_joinHold && _joinHold.rosterFrame < 0 && slots.includes(_playerSlot) && rosterFrame >= _joinHold.stateFrame) {
      _joinHold.rosterFrame = rosterFrame;
      _syncLog(`LATE-JOIN-HOLD roster f=${rosterFrame}: own input neutral below tag ${rosterFrame + JOIN_HOLD_LEAD}`);
    }
    if (!scheduled || _playerSlot === 0 || !_maskSchedule.active()) return;
    const joined = addedSlots.filter((slot) => slot !== _playerSlot);
    if (joined.length === 0) return;
    const ranThroughTag = _maskSchedule.frontier() - 1 - DELAY_FRAMES;
    if (!window.KNCore.lateJoinInput.admittedLate(rosterFrame, ranThroughTag, JOIN_HOLD_LEAD)) return;
    _syncLog(
      `ROSTER-ADMIT-LATE f=${_frameNum}: ran tags of slot(s) [${joined.join(',')}] up to ${ranThroughTag} as absent, ` +
        `past the joiner's hold (roster f=${rosterFrame}); asking the host for its state`,
    );
    KNEvent('desync', `roster admission heard late f=${_frameNum}`, {
      kind: 'roster-admit-late',
      rosterFrame,
      ranThroughTag,
      frame: _frameNum,
    });
    _askHostStateForLateRoster('ROSTER-ADMIT-LATE', 'roster admission late');
  };

  // The inputs `slot` ran with on the tags the frames still in the ring
  // applied (a replay can run those again), as the ring holds them: only the
  // ones it holds, none for a slot it holds nothing of.
  const _ringInputsRan = (mod, slot) => {
    const ranThrough = (mod._kn_get_frame?.() ?? _frameNum) - DELAY_FRAMES;
    const out = [];
    if (!mod._kn_get_input || !_rbInputPtr) return out;
    for (let tag = Math.max(0, ranThrough - (_rbRollbackMax + 2)); tag < ranThrough; tag++) {
      const i = _rbGetInput(mod, slot, tag);
      if (i !== KNShared.ZERO_INPUT) out.push({ tag, i: { ...i } });
    }
    return out;
  };

  // The cut of a removed player's input (web/src/removed-input.ts,
  // specs/removed_input.qnt): what the host applied in `slot` on the tags
  // from `from` up to the cut tag, read from this page's (the host's) ring
  // before the slot is touched. It is final: from now on the host takes no
  // input of that player (_admissionInputFloor), so its ring keeps these.
  const _hostRosterCut = (mod, slot, rosterFrame) => {
    const RI = window.KNCore.removedInput;
    const cut = RI.cutTag(rosterFrame, DELAY_FRAMES);
    const from = Math.max(0, cut - RI.wordSpan(_rbRollbackMax, DELAY_FRAMES, DELAY_FRAMES + 8));
    const inputs = [];
    for (let tag = from; tag < cut; tag++) {
      const i = _rbGetInput(mod, slot, tag);
      inputs.push({ buttons: i.buttons | 0, lx: i.lx | 0, ly: i.ly | 0, cx: i.cx | 0, cy: i.cy | 0 });
    }
    return { rosterFrame, slot, cut, from, inputs };
  };

  // Write the host's cut of `slot` into this page's C ring and find the
  // first frame this page ran with another input for it. Below the cut the
  // ring gets the host's inputs, as real ones (a replay runs them again
  // unchanged, and no input of the player replaces them: the slot takes none
  // until it is admitted again). Two neutral tags anchor the cut. The slot
  // stays inactive until a live feed. Returns the differing frame or -1.
  const _cutRemovedInput = (mod, slot, cut, reason) => {
    const RI = window.KNCore.removedInput;
    const record = _lateJoinInputWindows.get(slot);
    if (!mod?._kn_feed_input || !mod._kn_rollback_slot_reset || !record) return -1;
    // What this page applied on the tags of the frames still in its ring
    // (the ones it can run again, as _ringInputsRan keeps them across a
    // reset): the ring holds the input each tag last ran with. An older frame
    // is final here, whatever it ran with.
    const ranThrough = (mod._kn_get_frame?.() ?? _frameNum) - DELAY_FRAMES;
    const checkFrom = Math.max(cut.from, ranThrough - (_rbRollbackMax + 2));
    const ran = [];
    const rule = [];
    let lateFrame = -1;
    for (let tag = checkFrom; tag < ranThrough; tag++) {
      ran.push(RI.packInput(_rbGetInput(mod, slot, tag)));
      rule.push(RI.packInput(RI.cutInputAt(cut, tag)));
    }
    const k = RI.firstDiffering(ran, rule);
    if (k >= 0) lateFrame = checkFrom + k + DELAY_FRAMES;
    mod._kn_rollback_slot_reset(slot);
    _corePhantomHistory.delete(slot);
    // An older core can still replay the cut using ordinary feeds.
    const store = mod._kn_store_cut_input ?? mod._kn_feed_input;
    for (let tag = cut.from; tag < cut.cut; tag++) {
      const i = RI.cutInputAt(cut, tag);
      _feedWatchedFrame(mod, slot, tag, () => store(slot, tag, i.buttons, i.lx, i.ly, i.cx, i.cy));
    }
    for (let tag = Math.max(0, cut.cut); tag < cut.cut + 2; tag++) {
      _feedWatchedFrame(mod, slot, tag, () => store(slot, tag, 0, 0, 0, 0, 0));
    }
    record.cut = cut.cut;
    record.absentSince = cut.cut;
    _syncLog(
      `ROSTER-CUT (${reason}) slot=${slot} roster f=${cut.rosterFrame} cut=${cut.cut} from=${cut.from} ` +
        `ranThrough=${ranThrough - 1}${lateFrame >= 0 ? ` late from f=${lateFrame}` : ''}`,
    );
    if (lateFrame >= 0) {
      // What this page filed for the frames it runs again describes the
      // state they replace.
      window.KNDesync?.forgetFrom(lateFrame);
      _rbCheckBook?.forgetFrom(lateFrame);
      _trainingCapture?.rewind(lateFrame);
      _networkQualityShadow?.clear();
      if (!_cutRerun || lateFrame < _cutRerun.from) _cutRerun = { from: lateFrame, at: performance.now() };
    }
    return lateFrame;
  };

  // A page that ran frames with other inputs than a cut gives runs them
  // again, at a tick boundary: from its own ring when it still holds the
  // first of them and nothing else is under way (a replay, a catch-up, a
  // state to load), else from the host's state. A replay or state under way
  // is waited out, CUT_RERUN_WAIT_MS at most (I1). A host state loaded
  // meanwhile replaces it (applySyncState).
  const CUT_RERUN_WAIT_MS = 1000;
  const _serviceCutRerun = () => {
    if (!_cutRerun) return;
    const mod = window.EJS_emulator?.gameManager?.Module;
    const busy =
      _catchUpTo >= 0 ||
      !!_pendingResyncState ||
      (mod?._kn_get_replay_depth?.() ?? 0) > 0 ||
      (mod?._kn_peek_pending_rollback?.() ?? -1) >= 0;
    if (busy && performance.now() - _cutRerun.at < CUT_RERUN_WAIT_MS) return;
    const { from } = _cutRerun;
    _cutRerun = null;
    const canRerun = !busy && _canCatchUp() && !!mod?._kn_restore_frame;
    const step = window.KNCore.removedInput.rerunStep(from, _frameNum, _rbRollbackMax, canRerun);
    if (step === 'nothing') return;
    if (step === 'local' && _rerunFromRing(mod, from)) return;
    _syncLog(
      `ROSTER-CUT-LATE f=${_frameNum}: frames from ${from} ran with other inputs; asking the host for its state`,
    );
    KNEvent('desync', `removed player's input heard late f=${_frameNum}`, {
      kind: 'roster-cut-late',
      from,
      frame: _frameNum,
    });
    _askHostStateForLateRoster('ROSTER-CUT-LATE', 'roster cut late');
  };

  // Run the frames from `from` up to the one this page is on again, from the
  // ring's state of `from`: a catch-up (_startCatchUp), as after a host
  // state from before this frame, on the inputs the ring now holds.
  const _rerunFromRing = (mod, from) => {
    const to = _frameNum;
    if (!mod._kn_restore_frame(from)) {
      _syncLog(`ROSTER-CUT-RERUN f=${to}: the ring no longer holds frame ${from}`);
      return false;
    }
    // Restoring a state can leave the runner stale (R1), as a state load does.
    recaptureManualRunner(mod, 'cut re-run');
    mod._kn_set_frame(from);
    if (mod._kn_get_frame?.() !== from) {
      _syncLog(`ROSTER-CUT-RERUN f=${to}: kn_set_frame refused ${from}`);
      _handleCoreFatal('cut-rerun', new Error(`Native frame refused re-run frame ${from}`));
      return true;
    }
    _frameNum = from;
    KNState.frameNum = from;
    _syncLog(`ROSTER-CUT-RERUN from=${from} to=${to}`);
    _startCatchUp(mod, from, to);
    return true;
  };

  // This page leaves the scheduled rule for the rest of the match: the mask
  // follows each roster at once, as on a page from before the rule.
  const _fallBackToImmediateMasks = (why) => {
    if (!_maskMatchScheduled) return;
    _maskMatchScheduled = false;
    _maskSchedule.stop();
    _syncLog(`CONTROLLER-MASK-RULE immediate f=${_frameNum}: ${why}`);
  };

  // Host: the player in `slot` said it can run the scheduled rule. A
  // synthetic peer (the demo's) is this page's own.
  const _maskSlotCapable = (slot) => {
    const [sid, peer] = _peerEntryForSlot(slot) || [];
    if (peer?.synthetic === true) return true;
    return !!sid && _maskCapablePeers.get(sid) === true;
  };

  // File the host's roster of `rosterFrame` (broadcast here or heard from
  // the host). It takes effect at rosterFrame + MASK_LEAD on every page.
  const _fileRosterControllerMask = (rosterFrame, slots, reason) => {
    if (!_maskSchedule.active()) {
      _applyControllerPresentMask(reason);
      return;
    }
    const mask = _rosterControllerMask(slots);
    if (!mask) return;
    const filed = _maskSchedule.fileRoster(rosterFrame, mask);
    if (filed.maskBefore !== mask || filed.late) {
      _syncLog(
        `ROSTER-MASK (${reason}) 0x${mask.toString(16)} from f=${filed.from} ` +
          `(roster f=${rosterFrame}, was 0x${filed.maskBefore.toString(16)}, run up to f=${_maskSchedule.frontier() - 1})`,
      );
    }
    if (filed.late) _askHostStateAfterLateRoster(filed, mask, reason);
  };

  // Just before a frame is stepped: the core gets the mask filed for it. The
  // frame is C's when the C engine runs (kn_pre_tick has picked it: the
  // replay frame, or the forward one), else the page's. Returns the frame,
  // or -1 when no match is running.
  const _applyControllerMaskForStep = (branch) => {
    if (!_maskSchedule.active()) return -1;
    let frame = _frameNum;
    const mod = window.EJS_emulator?.gameManager?.Module;
    if (_useCRollback && mod?._kn_get_frame) {
      const cFrame = mod._kn_get_frame();
      if (cFrame !== frame) {
        if (!_maskFrameMismatchLogged) {
          _maskFrameMismatchLogged = true;
          _syncLog(`controller mask: stepping C frame ${cFrame} with _frameNum=${frame} (branch=${branch})`);
        }
        frame = cFrame;
      }
    }
    _setCoreControllerMask(_maskSchedule.maskAt(frame), 'frame', frame);
    return frame;
  };

  // Apply the real player-count mask the *instant* the WASM export is
  // callable, before EmulatorJS schedules its first retro_run frame. Without
  // this, the C-side default of 0x0f makes SSB64 see all four pads as
  // present during the ~150-frame boot sequence — and when we narrow the
  // mask later (at PHASE_EMU_READY) ports 3+4 visibly toggle off on CSS.
  // Polled because the WASM module instantiates asynchronously and there is
  // no synchronous "module ready" hook from EmulatorJS.
  let _earlyMaskApplied = false;
  let _earlyMaskPoller = null;
  const _scheduleEarlyControllerMask = () => {
    _earlyMaskApplied = false;
    if (_earlyMaskPoller) {
      clearInterval(_earlyMaskPoller);
      _earlyMaskPoller = null;
    }
    const start = performance.now();
    _earlyMaskPoller = setInterval(() => {
      if (_earlyMaskApplied) {
        clearInterval(_earlyMaskPoller);
        _earlyMaskPoller = null;
        return;
      }
      const mod = window.EJS_emulator?.gameManager?.Module;
      if (mod?._kn_set_controller_present_mask) {
        _applyControllerPresentMask('wasm-ready');
        _earlyMaskApplied = true;
        clearInterval(_earlyMaskPoller);
        _earlyMaskPoller = null;
        _syncLog(`early controller mask applied after ${Math.round(performance.now() - start)}ms`);
      } else if (performance.now() - start > 30000) {
        clearInterval(_earlyMaskPoller);
        _earlyMaskPoller = null;
        _syncLog('early controller mask: WASM export never appeared within 30s');
      }
    }, 16);
  };

  // _resetControllerPresentMask was previously called on stopSync to write
  // 0x0f back to the C engine. That left the next emulator boot starting
  // with all 4 ports "present" until JS narrowed it again — the same toggle
  // bug we fix above. Don't write a stale default; just clear our local
  // bookkeeping so the next boot's _applyControllerPresentMask issues a
  // fresh C call against whatever the new player count is.
  const _resetControllerPresentMask = () => {
    _lastControllerPresentMask = -1;
    _lastControllerPresentMaskModule = null;
    _maskSchedule.stop();
    _maskMatchScheduled = true;
    _maskAnnouncedFrame = -1;
    _lastBroadcastRosterFrame = -1;
    _maskFrameMismatchLogged = false;
    _earlyMaskApplied = false;
    if (_earlyMaskPoller) {
      clearInterval(_earlyMaskPoller);
      _earlyMaskPoller = null;
    }
  };

  // -- Smash Remix RNG state addresses --
  // Keep these for late-join state transfer and diagnostics. The live per-frame
  // path below deliberately does not force-write them; older attempts touched
  // version-dependent RNG/frame-counter addresses and created new risk.
  const KN_RNG_SEED_RDRAM = 0x0003b940; // sSYUtilsRandomSeed
  const KN_RNG_ALT_SEED_RDRAM = 0x000a0578; // alternate seed
  // ── Per-game RDRAM addresses ──────────────────────────────────────────
  // Keep SSB64 base and Smash Remix addresses physically separate. These
  // games store game state at different RDRAM offsets; conflating them
  // (e.g. applying decomp-derived addresses to Remix or vice versa) silently
  // breaks rollback gating and was the cause of the 2026-04-29 regression.
  // Always cite the source file when adding/changing a constant here.
  //
  // scene_curr — happens to be the same in both games (verified):
  //   SSB64 base: gSCManagerSceneData @ 0x800A4AD0
  //     (ssb-decomp/src/sc/scmanager.c:29-30, struct SCCommonData.scene_curr at offset 0)
  //   Smash Remix: current_screen @ 0x800A4AD0
  //     (smashremix/src/Global.asm: `constant current_screen(0x800A4AD0)`)
  const KN_SCENE_CURR_RDRAM = 0x000a4ad0;

  // game_status — DIFFERS by game. Used to gate rollback prediction:
  // during menus (status != 1), rollback's stash-and-restore only preserves
  // in-match gameplay state, so we run pure lockstep there. Byte semantics:
  // 0=wait, 1=ongoing, 2=paused, 5=end.
  //
  //   Smash Remix: game_status @ 0x800A4D19
  //     (smashremix/src/Global.asm:165: `constant game_status(0x800A4D19)`)
  //     Word-aligned 0x000a4d18, byte 1 of the BE word = game_status.
  const KN_REMIX_GAME_STATUS_WORD_RDRAM = 0x000a4d18;
  //   SSB64 base: gSCManagerBattleState->game_status, struct offset 0x11
  //     (ssb-decomp/src/sc/sctypes.h SCBattleState). gSCManagerBattleState
  //     @ 0x800A50E8 (symbols_us.txt) points at the live struct:
  //     gSCManagerTransferBattleState @ 0x800A4D08 for a normal VS match
  //     (so status @ 0x800A4D19, the same byte Remix uses), and
  //     gSCManagerVSBattleState @ 0x800A4EF8 only for sudden death
  //     (ssb-decomp/src/sc/sccommon/scvsbattle.c scVSBattleStartScene).
  //     Reading 0xA4F08 directly (the previous constant) saw the
  //     sudden-death struct, whose status stays 0 all match.
  const KN_SSB64_BATTLE_STATE_PTR_RDRAM = 0x000a50e8;
  const KN_BATTLE_STATE_STATUS_WORD_OFFSET = 0x10; // byte 1 of this BE word
  let _rngPatched = false;
  let _rngSeed = 0;
  let _rdramBase = 0; // WASM heap byte offset of RDRAM

  const _hashString = (str) => {
    let h = 0x811c9dc5; // FNV-1a offset basis
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 0x01000193); // FNV prime
    }
    return h >>> 0;
  };

  const _getRdramBase = (mod) => {
    if (_rdramBase) return _rdramBase;
    if (!mod._get_memory_data || !mod.stringToNewUTF8) return 0;
    const key = mod.stringToNewUTF8('RETRO_MEMORY_SYSTEM_RAM');
    const result = mod._get_memory_data(key);
    mod._free(key);
    if (!result) return 0;
    const [size, ptr] = mod.UTF8ToString(result).split('|').map(Number);
    if (!ptr || size < 0x800000) return 0;
    _rdramBase = ptr;
    return ptr;
  };

  const _rdram32 = (mod, rdramOffset) => {
    return (_rdramBase >> 2) + (rdramOffset >> 2);
  };

  // Read game_status from RDRAM. Returns 1 when the match is actively
  // running (gameplay), 0 during menus/CSS/stage-select, or -1 if RDRAM
  // isn't available yet or this is a non-Remix game (no reader wired).
  //
  // BYTE ORDER: mupen64plus stores RDRAM in host (little-endian) byte
  // order. N64 byte 1 of a BE word is at LE offset (byte_offset ^ 3).
  // Using HEAPU32 + shift avoids XOR-3 confusion: read the 32-bit word
  // at the word-aligned address, then extract the correct byte position.
  let _inGameplay = false;
  let _inGameplayLoggedAt = -1; // frame where we last logged a transition
  const _readGameStatus = () => {
    if (!_rdramBase || !_isSmashRemix()) return -1;
    const mod = window.EJS_emulator?.gameManager?.Module;
    if (!mod?.HEAPU32) return -1;
    const word = mod.HEAPU32[(_rdramBase + KN_REMIX_GAME_STATUS_WORD_RDRAM) >> 2];
    return (word >> 16) & 0xff;
  };

  const _readSceneCurr = () => {
    if (!_isSmashRemix()) return 0;
    const mod = window.EJS_emulator?.gameManager?.Module;
    if (!_rdramBase || !mod?.HEAPU8) return 0;
    return mod.HEAPU8[_rdramBase + (KN_SCENE_CURR_RDRAM ^ 3)] & 0xff;
  };

  // Raw scene and status for both supported Smash ROM families.
  const _readSmashSceneStatus = () => {
    const out = { scene: -1, status: -1, ready: false, remix: false };
    try {
      out.remix = !!_isSmashRemix?.();
      if (!_rdramBase) return out;
      const mod = window.EJS_emulator?.gameManager?.Module;
      if (!mod?.HEAPU8 || !mod?.HEAPU32) return out;
      out.ready = true;
      out.scene = mod.HEAPU8[_rdramBase + (KN_SCENE_CURR_RDRAM ^ 3)] & 0xff;
      let statusAddr = KN_REMIX_GAME_STATUS_WORD_RDRAM;
      if (!out.remix) {
        const ptr = mod.HEAPU32[(_rdramBase + KN_SSB64_BATTLE_STATE_PTR_RDRAM) >> 2] >>> 0;
        const phys = ptr & 0x1fffffff;
        // Before the first battle the pointer can be unset; the transfer
        // struct is where a normal match's status lives anyway.
        if (ptr >= 0x80000000 && phys < 0x800000 && (phys & 3) === 0) {
          statusAddr = phys + KN_BATTLE_STATE_STATUS_WORD_OFFSET;
        }
      }
      const word = mod.HEAPU32[(_rdramBase + statusAddr) >> 2];
      out.status = (word >> 16) & 0xff;
    } catch (_) {}
    return out;
  };

  const _isControllableMenuScene = (scene) => {
    // Smash Remix / SSB64 scenes: 1=Title, 7=Mode Select, 8-21=menus,
    // CSS, stage select, and 55=Remix startup/menu shell. These screens
    // are edge-sensitive: predicting or fabricating one A/Start/down frame
    // can put peers on different paths.
    return scene === 1 || (scene >= 7 && scene <= 21) || INITIAL_SMASH_FALLBACK_SCENES.has(scene);
  };

  // Where the game is (Smash Remix): a battle in play is scene 22, status 1.
  const _readMenuPhase = () => {
    const gameStatus = _readGameStatus();
    const sceneCurr = _readSceneCurr();
    return {
      gameStatus,
      sceneCurr,
      gameplay: sceneCurr === 22 && gameStatus === 1,
    };
  };

  const _isRbCheckGameplayPhase = () => {
    // RB-CHECK validates rollback determinism. On Smash Remix it hashes only a
    // battle in play: hashing menus and post-match results turns harmless
    // post-match menu drift into a false rollback desync.
    return !_isSmashRemix() || _readMenuPhase().gameplay;
  };

  const _initRNGSync = (mod) => {
    if (_rngPatched || !_isSmashRemix()) return false;
    const base = _getRdramBase(mod);
    if (!base) return false;
    _rngSeed = _savedGame?.rngSeed ?? _hashString(KNState.matchId || 'kn-default');
    _rngPatched = true;
    _syncLog(`RNG sync enabled: baseSeed=0x${_rngSeed.toString(16)} rdramBase=0x${base.toString(16)}`);
    return true;
  };

  const _syncRNGSeed = (mod, frameNum) => {
    if (!_rngPatched || !_rdramBase) return;
    // Do not force-write Smash Remix RNG fields every frame. The rollback C
    // audit proved 0x03CB30 is dSYAudioCurrentTic, not a gameplay frame
    // counter, and the alternate seed address is Remix-version dependent.
    // Let the game advance RNG naturally; the host-authoritative initial title
    // state keeps CSS/menu random selection aligned without live RDRAM writes.
    void mod;
    void frameNum;
  };

  // Manual mode / rAF interception state (native refs managed by APISandbox)
  let _manualSchedulerModule = null;
  let _pendingRunner = null; // captured Emscripten MainLoop_runner
  let _manualMode = false; // true once enterManualMode() called
  let _stallStart = 0; // timestamp when current stall began
  let _awaitingLateJoinState = false; // true when late-join path taken, prevents normal sync
  let _isApplyingLateJoinState = false; // re-entrancy guard for handleLateJoinState (rejects dup state packets mid-load)
  let _tickInterval = null;
  let _tickRaf = null;
  let _tickWorker = null;
  let _coreFatalError = false; // set once the WASM core traps; the page must reload to play again
  let _coreFatalMessage; // the message a stopped start showed; a later start shows it again
  let _externalTickPaused = false; // demo/UI pause: gates the tick callback without tearing down state
  let _tickNextAt = 0;
  const TICK_TARGET_MS = 1000 / 60;
  const TICK_PUMP_INTERVAL_MS = 6;
  // Work one pump may do on replay ticks before yielding (see the pump).
  const TICK_REPLAY_PUMP_BUDGET_MS = 12;
  let _tickReplayOnly = false; // last tick only re-simulated; the 60 Hz slot is unspent
  const TICK_MAX_BACKLOG_SLOTS = 12; // was 4, which a 5+ frame rollback's replay could exceed
  let _tickDroppedSlots = 0; // slots skipped by the backlog reset (reported in knTickProfileSummary)
  const _stopTickPump = () => {
    _networkQualityShadow?.clear();
    if (_tickInterval !== null) clearInterval(_tickInterval);
    if (_tickRaf !== null) APISandbox.nativeCancelRAF(_tickRaf);
    _tickWorker?.terminate();
    _tickWorker = null;
    _tickInterval = null;
    _tickRaf = null;
  };
  // Saved originals of WASM speed-control functions — neutralized during lockstep
  let _origToggleFF = null; // Module._toggle_fastforward
  let _origToggleSM = null; // Module._toggle_slow_motion

  // State sync — host-authoritative guest reloads for recovery paths.
  let _syncEnabled = false; // enabled by default at init; host can disable from the toolbar
  // (sync compression uses CompressionStream/DecompressionStream directly)
  let _syncCheckInterval = 10; // check hash every N frames (~166ms at 60fps)
  let _syncBaseInterval = 10; // direct RDRAM reads are ~0.1ms (no getState)
  // Coordinated state injection: guest requests capture at a future frame so both
  // sides reach that frame together — host captures at exactly that frame, guest
  // applies it there. Snap = 0 (both are at the same frame). Stall = RTT/2 frames.
  const SYNC_COORD_DELTA = 15; // frames ahead to schedule capture; must exceed RTT in frames
  // Hash byte limit (65536) is set inside the sync worker's fnv1a function
  let _resyncCount = 0;
  let _consecutiveResyncs = 0; // incremented on each resync, reset on sync OK
  let _syncMismatchStreak = 0; // consecutive anchor-hash mismatches without a successful sync-OK
  // Escalate to full resync after this many consecutive mismatches (delta syncs stopped converging).
  // At 10-frame interval: 5 mismatches ≈ 50 frames ≈ 0.8s — fast enough to catch stuck delta loops.
  let _lastResyncToastTime = 0; // wall-clock ms of last 'Desync corrected' toast (throttle)
  // Resync cooldown: minimum time between applying a state and sending the next explicit request.
  // Exponential backoff on _consecutiveResyncs: if corrections keep re-diverging immediately,
  // back off to avoid a snap every second. Resets to 400ms baseline on sync OK.
  // Schedule: 400ms → 400ms → 800ms → 1600ms → 3200ms → 6400ms → 8000ms (cap).
  // At cap, persistent non-determinism produces ~1 snap/9s — tolerable vs ~1 snap/s at 400ms flat.
  const _resyncCooldownMs = () => {
    if (!_hasKnSync) return 10000;
    return Math.min(8000, 400 * Math.pow(2, Math.max(0, _consecutiveResyncs - 1)));
  };

  // -- Sync log ring buffer (downloadable from toolbar) ----------------------
  // Sized so a 60-minute match at ~17 events/sec/peer fits without dropping
  // boot/menu entries off the front. The earlier 10K cap rotated out the
  // first ~5 min of a 10-min match, hiding desync triggers like the
  // MENU→GAMEPLAY init sequence behind already-discarded entries.
  // ~150 B/entry ⇒ ~9 MB peak; survivable on iOS Safari.
  const SYNC_LOG_MAX = 60000;
  const _syncLogRing = KNShared.createSyncLogRing(SYNC_LOG_MAX);
  let _startTime = 0;

  // Delta session-log flush: each flush sends only entries newer than the
  // highest seq the server has acked, capped per-flush so one flush can
  // never approach the Socket.IO max_http_buffer_size (4MB). Advanced only
  // from the server's ack (socket ack callback / HTTP response JSON), never
  // optimistically — an unacked or rate-limited flush is simply resent.
  const SYNC_LOG_FLUSH_MAX_ENTRIES = 5000;
  let _syncLogAckedSeq = -1;

  const SYNC_LOG_FLUSH_MS = _isLocalDev && _knLiveFlush ? 1000 : 5000;
  const _knVerboseSyncConsole = _diagnosticOptions.verbose;
  const _isConsoleCriticalSyncLog = (msg) => {
    const text = String(msg);
    return (
      text.includes('MISMATCH') ||
      text.includes('STATE-DRIFT') ||
      text.includes('FATAL') ||
      text.includes('RB-INVARIANT') ||
      text.includes('REPLAY-NORUN') ||
      text.includes('RB-LIVE-MISMATCH') ||
      text.includes('AUDIO-DEATH') ||
      text.includes('DESYNC') ||
      text.includes('GP-D') ||
      text.includes('REGION-DIFF') ||
      text.includes('BOOT-SYNC') ||
      text.includes('reconnect') ||
      text.includes('RECOVERY') ||
      text.includes('STUCK')
    );
  };
  // Critical lines flush at most once per CRITICAL_FLUSH_MIN_MS, the rest
  // coalescing into one trailing flush. One drifting RB-CHECK logs several in a
  // row (STATE-DRIFT, GP-DRIFT, GP-DUMP, RB-REGION-DIFF), each flush carries
  // the whole input audit (megabytes late in a match), and flushing per line
  // ran the server out of memory.
  const CRITICAL_FLUSH_MIN_MS = 3000;
  let _lastCriticalFlushAt = -Infinity;
  let _criticalFlushTimer = null;
  const _flushSyncLogCritical = () => {
    if (_criticalFlushTimer) return;
    const flush = () => {
      _criticalFlushTimer = null;
      _lastCriticalFlushAt = performance.now();
      try {
        _flushSyncLog();
      } catch (_) {}
    };
    const wait = _lastCriticalFlushAt + CRITICAL_FLUSH_MIN_MS - performance.now();
    if (wait <= 0) flush();
    else _criticalFlushTimer = setTimeout(flush, wait);
  };

  // Every webrtc-signal carries attemptId {page, attempt}: this page's id,
  // made once when it loads, and its count of the offers it has made to that
  // player. An offer carries its own; an answer and a candidate carry the one
  // of the offer their connection was made for (kept on the RTCPeerConnection
  // as _knAttempt). onWebRTCSignal enforces attemptId via KNCore.attemptId so
  // stale SDP/ICE signals from superseded reconnect attempts are dropped.
  let _attemptPage = null;
  const _offerCounts = new Map();
  const _attemptPageId = () => {
    if (_attemptPage === null) {
      _attemptPage =
        window.KNCore?.attemptId?.newPageId?.() ?? `p${Math.random().toString(16).slice(2)}${Date.now().toString(16)}`;
    }
    return _attemptPage;
  };
  const _offerCountKey = (slot, key) => (slot === null || slot === undefined ? `sid:${key}` : slot);
  const _nextAttemptId = (slot, key) => {
    const countKey = _offerCountKey(slot, key);
    const attempt = (_offerCounts.get(countKey) ?? 0) + 1;
    _offerCounts.set(countKey, attempt);
    return { page: _attemptPageId(), attempt };
  };
  const _readAttemptId = (value) => window.KNCore?.attemptId?.readAttemptId?.(value) ?? null;
  const _signalApplies = (kind, { awaitingAnswer = false, held = null, incoming = null }) => {
    if (window.KNCore?.attemptId?.signalApplies) {
      return window.KNCore.attemptId.signalApplies(kind, { awaitingAnswer, held, incoming });
    }
    if (!incoming) return kind === 'answer' ? !!awaitingAnswer : true;
    if (kind === 'offer') {
      if (!held) return true;
      return !(incoming.page === held.page && incoming.attempt < held.attempt);
    }
    if (kind === 'answer') {
      if (!awaitingAnswer) return false;
      if (!held) return true;
      return incoming.page === held.page && incoming.attempt === held.attempt;
    }
    if (!held) return true;
    return incoming.page === held.page && incoming.attempt === held.attempt;
  };
  const _shouldOfferOnHeal = (mySlot, theirSlot) => {
    if (window.KNCore?.attemptId?.shouldOfferOnHeal) {
      return window.KNCore.attemptId.shouldOfferOnHeal(mySlot, theirSlot);
    }
    return Number.isInteger(mySlot) && mySlot >= 0 && Number.isInteger(theirSlot) && theirSlot >= 0
      ? mySlot < theirSlot
      : true;
  };

  // The strings peers send over the DataChannels, and the server's
  // session-log ack, are checked against web/src/peer-protocol.ts and
  // protocol.gen.ts before a handler reads them (KNCore.protocol.createBoundary):
  // one off its schema is dropped, and the first drop of each kind for each
  // reason is logged, never its values: in the sync log, and on the console
  // as play.js logs its own. Made on first use: kn-core.js loads after this file.
  let _peerBoundaryInstance = null;
  const _peerBoundary = () => {
    _peerBoundaryInstance ??= window.KNCore.protocol.createBoundary((line) => {
      _syncLog(line);
      console.warn(line);
    });
    return _peerBoundaryInstance;
  };

  const _syncLog = (msg) => {
    _syncLogRing.push({ t: performance.now(), f: _frameNum, msg });
    if (_knVerboseSyncConsole || _isConsoleCriticalSyncLog(msg)) {
      console.log(`[lockstep] ${msg}`);
    }
    // Flush on critical events only; periodic flushing is installed at
    // startLockstep(). Flushing every local-dev log entry serializes the full
    // growing input audit and can stall the game loop for seconds during
    // pacing-heavy sessions. Use ?knflush=live only for short diagnostics.
    const critical =
      msg.includes('MISMATCH') ||
      msg.includes('STATE-DRIFT') ||
      msg.includes('GP-D') ||
      msg.includes('REGION-DIFF') ||
      msg.includes('BOOT-SYNC') ||
      msg.includes('reconnect') ||
      msg.includes('RECOVERY') ||
      msg.includes('STUCK');
    if (_isLocalDev && _knLiveFlush) {
      try {
        _flushSyncLog();
      } catch (_) {}
    } else if (critical) {
      _flushSyncLogCritical();
    }
  };
  window._knSyncLog = _syncLog;

  // Format a STEP-THREW log line including a truncated stack trace.
  // The Asyncify export wrapper in the WASM JS shim hides the C-side
  // line info, but the JS frames around it (Asyncify.maybeStopUnwind,
  // wasm-function names if symbol-stripped) are enough to narrow the
  // failing export. Stack is the only differentiator beyond
  // "Aborted(unreachable)" without rebuilding the core with -sASSERTIONS.
  // Cap length so a deep stack doesn't blow the 10KB log entry budget.
  const _formatStepThrew = (branch, e) => {
    const name = e?.name || 'Error';
    const message = e?.message || String(e);
    let stack = e?.stack || '';
    // Drop the first line if it just repeats name+message (V8 does this).
    if (stack.startsWith(name) || stack.startsWith(`${name}:`)) {
      const nl = stack.indexOf('\n');
      if (nl > -1) stack = stack.slice(nl + 1);
    }
    // Compress whitespace, trim leading "    at " noise, cap to 1500 chars.
    stack = stack
      .split('\n')
      .map((l) => l.trim().replace(/^at\s+/, ''))
      .filter(Boolean)
      .slice(0, 16)
      .join(' | ');
    if (stack.length > 1500) stack = stack.slice(0, 1500) + '…';

    return `STEP-THREW f=${_frameNum} branch=${branch}: ${name}: ${message} | stack=${stack}`;
  };

  // MF6: Detection-only tick watchdog snapshot emitter. Gathers a
  // rich view of every candidate stall state so the analyzer can
  // attribute a stuck frame to a specific root cause. Does NOT take
  // recovery action — see docs/netplay-invariants.md for the
  // philosophy behind this being passive.
  const _emitTickStuckSnapshot = (severity, stuckMs) => {
    const peerSnap = {};
    for (const [sid, p] of Object.entries(_peers)) {
      peerSnap[sid] = {
        slot: p.slot,
        dc: p.dc?.readyState ?? 'null',
        buffered: p.dc?.bufferedAmount ?? 0,
        lastFrameFromPeer: p.lastFrameFromPeer ?? -1,
        lastAckAdvanceMs: p.lastAckAdvanceTime > 0 ? Math.round(performance.now() - p.lastAckAdvanceTime) : -1,
        phantom: !!_peerPhantom?.[p.slot],
        lastRemoteFrame: _lastRemoteFramePerSlot?.[p.slot] ?? -1,
        bufSize: Object.keys(_remoteInputs?.[p.slot] || {}).length,
      };
    }

    // Inferred cause: pick the most likely culprit flag so the log
    // line is immediately actionable without needing to parse the
    // full peer snapshot. Order matters — we check the most specific
    // causes first.
    let cause = 'unknown';
    if (_wasmStepActive) cause = 'wasm-step-frozen';
    else if (window._rbPendingInit) cause = 'rb-pending-init';
    else if (_runSubstate === RUN_AWAITING_RESYNC) cause = 'awaiting-resync';
    else if (_syncTargetFrame > 0) cause = `coord-sync-waiting-for-f${_syncTargetFrame}`;
    else if (_stallStart > 0) cause = 'input-stall';
    else if (_runSubstate === RUN_RB_STALL) cause = 'rollback-stall';
    else if (_runSubstate === RUN_PACING) cause = 'pacing-throttle';

    // Per-tick early-return tag counts and recent history. When cause=
    // 'unknown' the existing flag check missed the culprit; the per-
    // return-path counter (incremented at every marked early-return in
    // tick) localizes which gate is firing repeatedly. Most-recent 12
    // marks show the immediate sequence that led to the stuck state.
    const recentMarks =
      typeof _tickReturnRing !== 'undefined'
        ? _tickReturnRing
            .slice(-12)
            .map((r) => `${r.t | 0}:f${r.frame}:${r.tag}`)
            .join('|')
        : '';
    const markCounts =
      typeof _tickReturnCounts !== 'undefined'
        ? Object.entries(_tickReturnCounts)
            .map(([k, v]) => `${k}=${v}`)
            .join(',')
        : '';
    _syncLog(
      `TICK-STUCK severity=${severity} f=${_frameNum} stuckMs=${Math.round(stuckMs)} ` +
        `cause=${cause} rbPending=${!!window._rbPendingInit} ` +
        `awaitingResync=${_runSubstate === RUN_AWAITING_RESYNC} syncTargetFrame=${_syncTargetFrame} ` +
        `scheduledSyncs=${_scheduledSyncRequests.length} ` +
        `pacing=${_runSubstate === RUN_PACING} rbStall=${_runSubstate === RUN_RB_STALL} ` +
        `wasmStep=${_wasmStepActive} stallStart=${_stallStart} ` +
        `tickMarks=[${markCounts}] recentMarks=[${recentMarks}] ` +
        `peers=${JSON.stringify(peerSnap)}`,
    );
  };

  const exportSyncLog = () => _syncLogRing.export();

  let _flushInterval = null;
  let _earlyFlushTimeout = null;
  let _cachedMatchId = null;
  let _cachedRoom = null;
  let _cachedUploadToken = null;
  let _socketFlushFails = 0;

  // Pull rollback counters (T2 breakdown) from the C engine for flush payload.
  const _buildRollbackStats = () => {
    const m = window.EJS_emulator?.gameManager?.Module;
    if (!_useCRollback || !m?._kn_get_rollback_count) return null;
    // A trapped core can leave buffered evidence even when its counters are unreadable.
    let base = null;
    try {
      base = {
        rollbacks: m._kn_get_rollback_count(),
        predictions: m._kn_get_prediction_count(),
        correctPredictions: m._kn_get_correct_predictions(),
        maxDepth: m._kn_get_max_depth?.() ?? 0,
        failedRollbacks: m._kn_get_failed_rollbacks?.() ?? 0,
        // Predictions whose ring slot was reused before the real input arrived.
        // Books balance: predictions = correct + rollbacks + failed + clobbered.
        // Spikes here flag a peer-freeze cascade rather than a counter bug.
        clobberedPredictions: m._kn_get_clobbered_predictions?.() ?? 0,
        // Experiment A: rollbacks absorbed by stick-tolerance window.
        // Rollback count reduction == toleranceHits (approximately).
        toleranceHits: m._kn_get_tolerance_hits?.() ?? 0,
      };
      // T2: misprediction breakdown — button-only, stick-only, both-differ.
      // Allocate a 3-int scratch buffer once and reuse it.
      if (m._kn_get_mispred_breakdown && m._malloc) {
        if (!window._rbMispredBuf) window._rbMispredBuf = m._malloc(12);
        if (!window._rbMispredBuf) return base;
        m._kn_get_mispred_breakdown(window._rbMispredBuf, 3);
        const view = new Int32Array(m.HEAP32.buffer, window._rbMispredBuf, 3);
        base.mispredBreakdown = {
          button: view[0],
          stick: view[1],
          both: view[2],
        };
      }
    } catch (_) {}
    return base;
  };

  const _buildFlushPayload = (final = false) => ({
    matchId: _cachedMatchId || KNState.matchId,
    slot: window._playerSlot,
    playerName: (() => {
      try {
        return localStorage.getItem('kaillera-name') || 'Player';
      } catch (_) {
        return 'Player';
      }
    })(),
    mode: _modeName(),
    // Identifies this ring instance to the server (see db.append_session_log
    // / migration 0002_session_log_chunks.sql): a reload, reconnect, or slot-reuse creates a new
    // ring (new epoch) that restarts seq at 0, and without this the server
    // would dedupe every new entry away against the old ring's last_seq.
    epoch: _syncLogRing.epoch,
    entries: _syncLogRing.entriesAfter(
      _syncLogAckedSeq,
      final ? Infinity : SYNC_LOG_FLUSH_MAX_ENTRIES,
      final ? Infinity : undefined,
    ),
    summary: {
      desyncs: KNState.sessionStats?.desyncs ?? 0,
      stalls: KNState.sessionStats?.stalls ?? 0,
      reconnects: KNState.sessionStats?.reconnects ?? 0,
      frames: _frameNum,
      duration_sec: Math.round((performance.now() - _startTime) / 1000),
      peers: Object.keys(KNState.peers || {}).length,
      // T2: rollback-mode aggregate stats (null outside rollback mode)
      rollback: _buildRollbackStats(),
      gameplayQuality: _gameplayQuality(),
      // T4: transport-level counters for packet-loss / redundancy telemetry
      rbTransport: _useCRollback
        ? {
            mode: _rbTransport,
            packetsSent: _rbTransportPacketsSent,
            dupsRecv: _rbTransportDupsRecv,
            dupRate: _rbTransportPacketsSent > 0 ? +(_rbTransportDupsRecv / _rbTransportPacketsSent).toFixed(4) : 0,
          }
        : null,
    },
    context: {
      ua: navigator.userAgent,
      mobile: /Mobi|Android/i.test(navigator.userAgent),
      // The actual emulator Module lives at window.EJS_emulator.gameManager.Module
      // (a stale window.Module reference would always report false, mis-tagging
      // every match as running the stock CDN core).
      forkedCore: !!window.EJS_emulator?.gameManager?.Module?._kn_set_deterministic,
      // T4: expose the transport mode in the per-match context so the
      // session log analyzer can group matches by mode without parsing logs.
      rbTransport: _useCRollback ? _rbTransport : 'n/a',
    },
    // Input audit records the server hasn't acked yet (see _auditPending).
    audit: { epoch: _auditEpoch, entries: _auditPending.slice(0, final ? undefined : AUDIT_FLUSH_MAX) },
  });

  // Advance the flush cursor only from a server-confirmed lastSeq — never
  // optimistically. An unacked or rate-limited flush is simply resent
  // (entriesAfter re-sends anything still above the cursor) next interval.
  //
  // `payload.epoch` is the ring epoch captured when the flush that produced
  // this ack was *sent*. If the ring has since been cleared (new epoch — a
  // stop() cycle overlapping with an in-flight flush), this ack describes a
  // last_seq under the OLD epoch and must not be applied to the new one's
  // cursor: the seq spaces aren't comparable, so "advancing" would actually
  // skip entries the new ring hasn't sent yet. The input audit follows the
  // same rule under its own epoch, and drops the records the ack covers.
  const _ackSyncLogFlush = (ack, payload) => {
    if (!ack) return;
    if (typeof ack.lastSeq === 'number' && payload.epoch === _syncLogRing.epoch && ack.lastSeq > _syncLogAckedSeq) {
      _syncLogAckedSeq = ack.lastSeq;
    }
    if (
      typeof ack.auditLastSeq === 'number' &&
      payload.audit?.epoch === _auditEpoch &&
      ack.auditLastSeq > _auditAckedSeq
    ) {
      _auditAckedSeq = ack.auditLastSeq;
      const keep = _auditPending.findIndex((r) => r.seq > _auditAckedSeq);
      _auditPending = keep < 0 ? [] : _auditPending.slice(keep);
    }
  };

  const _logEncoder = new TextEncoder();
  const _flushViaHttp = async (payload, { url, final, keepalive }) => {
    if (!url) return false;
    try {
      const body = keepalive ? window.KNCore.sessionLogKeepaliveBody(payload, keepalive) : JSON.stringify(payload);
      if (body === null) return false;
      const options = {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
        keepalive: !!keepalive,
      };
      let response = keepalive
        ? await window.KNCore.sendSessionLogKeepalive(keepalive, () => fetch(url, options))
        : await fetch(url, options);
      // A concurrent socket append may hold this slot's DB writer briefly.
      if (final && !keepalive && response.status === 429) {
        await new Promise((resolve) => setTimeout(resolve, 500));
        response = await fetch(url, options);
      }
      if (!response?.ok) return false;
      const ack = _peerBoundary().ack('session-log', await response.json());
      if (!ack) return false;
      _ackSyncLogFlush(ack, payload);
      return true;
    } catch (_) {
      return false;
    }
  };

  // Keep contiguous prefixes of both streams; advancing past a gap would
  // make the server deduplicate missing entries on a later flush.
  const _finalBatchEnd = (entries, offset, maxCount, byteBudget) => {
    let end = offset;
    let bytes = 0;
    while (end < entries.length && end - offset < maxCount) {
      const size = _logEncoder.encode(JSON.stringify(entries[end])).length + 1;
      if (end > offset && bytes + size > byteBudget) break;
      bytes += size;
      end++;
    }
    return end;
  };

  const _flushFinalLog = async (payload, target) => {
    let logOffset = 0;
    let auditOffset = 0;
    const budget = 2 * 1024 * 1024;
    // The envelope contains the same frozen summary and context on every batch.
    const empty = { ...payload, entries: [], audit: { ...payload.audit, entries: [] } };
    const available = budget - _logEncoder.encode(JSON.stringify(empty)).length;
    do {
      const logsRemain = logOffset < payload.entries.length;
      const auditsRemain = auditOffset < payload.audit.entries.length;
      const logBudget = auditsRemain ? Math.floor(available * 0.75) : available;
      const auditBudget = logsRemain ? available - logBudget : available;
      const logEnd = _finalBatchEnd(payload.entries, logOffset, SYNC_LOG_FLUSH_MAX_ENTRIES, logBudget);
      const auditEnd = _finalBatchEnd(payload.audit.entries, auditOffset, AUDIT_FLUSH_MAX, auditBudget);
      const batch = {
        ...payload,
        entries: payload.entries.slice(logOffset, logEnd),
        audit: { epoch: payload.audit.epoch, entries: payload.audit.entries.slice(auditOffset, auditEnd) },
      };
      if (!(await _flushViaHttp(batch, target))) return;
      logOffset = logEnd;
      auditOffset = auditEnd;
    } while (logOffset < payload.entries.length || auditOffset < payload.audit.entries.length);
  };

  // Drain the C engine's rb_log() buffer into the JS sync log, so its lines
  // ride along in `entries` to the server. The server's SessionLogPayload
  // Pydantic model only accepts matchId/entries/summary/context, so adding a
  // new top-level field would be silently dropped; emitting via _syncLog is
  // the path of least resistance. Lines are prefixed [C] so they're easy to
  // filter post-mortem.
  //
  // Each drain sends the whole buffer and empties it (kn_clear_debug_log), so
  // it only has to hold what is logged until the next drain; an older core
  // without that export keeps everything, and only the new tail is sent
  // (KNCore.cLogDrain). A line the C buffer had no room for is counted, and a
  // drain that finds the count grown says so (C-LOG-DROPPED).
  // kn_rollback_init starts the buffer and its count over: doRollbackInit
  // drains it first when it re-inits a running match, and resets both
  // counts after.
  let _cDebugLogLastLen = 0;
  let _cDebugLogDropped = 0;
  const _drainCDebugLog = () => {
    const m = window.EJS_emulator?.gameManager?.Module;
    if (!m?._kn_get_debug_log) return;
    try {
      const ptr = m._kn_get_debug_log();
      if (!ptr) return;
      const full = m.UTF8ToString ? m.UTF8ToString(ptr) : window.UTF8ToString?.(ptr);
      if (typeof full !== 'string') return;
      const step = window.KNCore.cLogDrain(full, _cDebugLogLastLen, typeof m._kn_clear_debug_log === 'function');
      if (step.clear) m._kn_clear_debug_log();
      _cDebugLogLastLen = step.drained;
      for (const line of step.tail.split('\n')) {
        if (line.trim()) _syncLog(`[C] ${line}`);
      }
      const dropped = m._kn_get_debug_log_dropped?.();
      if (typeof dropped === 'number') {
        const lost = window.KNCore.cLogDroppedSince(_cDebugLogDropped, dropped);
        _cDebugLogDropped = dropped;
        if (lost > 0) _syncLog(`C-LOG-DROPPED n=${lost}: the C log was full between two drains`);
      }
    } catch (_) {}
  };
  const _flushSyncLog = ({ final = false, keepalive = false, hidden = false } = {}) => {
    const matchId = _cachedMatchId || KNState.matchId;
    if (!matchId) return;
    const token = _cachedUploadToken || KNState.uploadToken;
    const room = _cachedRoom || KNState.room;
    const url =
      token && room ? `/api/session-log?token=${encodeURIComponent(token)}&room=${encodeURIComponent(room)}` : null;
    const target = { url, final, keepalive: keepalive ? 'exit' : hidden ? 'hidden' : null };
    // Drain the C debug log into JS sync log BEFORE building the flush
    // payload so the new entries are included.
    _drainCDebugLog();
    try {
      const payload = _buildFlushPayload(final || keepalive);
      if (target.keepalive) return _flushViaHttp(payload, target);
      if (target.final) return _flushFinalLog(payload, target);
      if (socket?.connected) {
        let acked = false;
        socket.emit('session-log', payload, (ack) => {
          if (payload.epoch !== _syncLogRing.epoch) return;
          const accepted = _peerBoundary().ack('session-log', ack);
          if (!accepted) return;
          acked = true;
          _socketFlushFails = 0;
          _ackSyncLogFlush(accepted, payload);
        });
        // If no ack within 5s, count as failure and try HTTP next time
        setTimeout(() => {
          if (!acked && payload.epoch === _syncLogRing.epoch) {
            _socketFlushFails++;
            if (_socketFlushFails >= 2) void _flushViaHttp(payload, target);
          }
        }, 5000);
      } else {
        return _flushViaHttp(payload, target);
      }
    } catch (_) {
      // Payload construction failed — try HTTP with minimal payload
      try {
        return _flushViaHttp(
          {
            matchId,
            slot: window._playerSlot,
            playerName: 'Player',
            mode: _modeName(),
            entries: [],
            summary: {
              desyncs: 0,
              stalls: 0,
              reconnects: 0,
              frames: _frameNum,
              duration_sec: Math.round((performance.now() - _startTime) / 1000),
              peers: 0,
            },
            context: {
              ua: navigator.userAgent,
              mobile: /Mobi|Android/i.test(navigator.userAgent),
              forkedCore: !!window.EJS_emulator?.gameManager?.Module?._kn_set_deterministic,
            },
          },
          target,
        );
      } catch (_2) {}
    }
  };

  // -- Canvas pixel hash + live RDRAM block hash helpers ---------------------

  // Capture the emulator canvas at 64×48 and return a FNV-1a hash of RGB pixels.
  // Returns 0 on any error (no canvas, CORS taint, WebGL buffer cleared, etc.).
  // Reuses a persistent offscreen canvas to avoid GC pressure every sync check.
  // Visual desync detection: hash the full-resolution rendered canvas.
  // Reads every pixel the player sees — zero false positives.
  // Uses WebGL readPixels for direct GPU framebuffer access, falls back
  // to 2D canvas drawImage if WebGL context isn't available.
  // Cost: ~2-5ms per call (GPU→CPU sync). Runs every 10 frames (~167ms).

  // -- Diagnostic functions (delegated to kn-diagnostics.js) --
  const _diagInstallHooks = () => _diag.installHooks();

  // -- State machine observer (read-only) ------------------------------------
  // Computes a human-readable state name from the boolean flags. Does NOT
  // control anything — the booleans remain the source of truth. This exists
  // to make the implicit state machine visible: log transitions, detect
  // illegal combinations, and prepare for eventual flag→enum migration.
  //
  // States (in priority order — first match wins):
  //   'idle'                — not started
  //   'gesture-wait'        — waiting for user gesture to unlock audio
  //   'booting'             — emulator loading
  //   'syncing'             — initial state sync in progress
  //   'late-join-wait'      — waiting for late-join state from host
  //   'late-join-paused'    — host paused for late-joiner
  //   'awaiting-resync'     — guest paused waiting for resync data
  //   'pacing-throttle'     — frame pacing cap active
  //   'rollback-stall'      — rollback engine stalled
  //   'running'             — tick loop active, normal gameplay
  //   'running:menu'        — running but in menu (pre-gameplay)
  //   'stopped'             — tick loop stopped (game ended or cleanup)
  let _lastComputedState = 'idle';
  let _lastPacingStateLogAt = 0;

  const _computeState = () => {
    // Boot lifecycle — derived from _phase enum
    if (_phase === PHASE_IDLE) return 'idle';
    if (_phase === PHASE_GAME_STARTED) return 'booting';
    if (_phase === PHASE_EMU_READY || _phase === PHASE_SYNCING) {
      if (_awaitingLateJoinState) return 'late-join-wait';
      return 'syncing';
    }
    if (_phase === PHASE_LOCKSTEP_READY) return 'stopped'; // ready but tick loop not started yet
    if (_phase === PHASE_STOPPED) return 'stopped';
    // Runtime sub-states (only when PHASE_RUNNING)
    if (_lateJoinHoldsFrame()) return RUN_LATE_JOIN_PAUSE;
    if (_runSubstate !== RUN_NORMAL) return _runSubstate;
    if (!_inGameplay) return 'running:menu';
    return 'running';
  };

  const _checkStateTransition = () => {
    const cur = _computeState();
    if (cur !== _lastComputedState) {
      const isPacingTransition = cur === RUN_PACING || _lastComputedState === RUN_PACING;
      const now = performance.now();
      if (!isPacingTransition || now - _lastPacingStateLogAt >= 1000) {
        _syncLog(`STATE ${_lastComputedState} → ${cur} f=${_frameNum}`);
        if (isPacingTransition) _lastPacingStateLogAt = now;
      }
      _lastComputedState = cur;
    }
  };

  const MAX_DECOMPRESSED_BYTES = 24 * 1024 * 1024;
  const MAX_SYNC_CHUNKS = 512;
  const MAX_SYNC_COMPRESSED_BYTES = 24 * 1024 * 1024;
  let _syncChunks = []; // incoming chunks from host DC
  let _syncChunksBytes = 0; // cumulative incoming bytes across _syncChunks
  let _syncExpected = 0; // expected chunk count
  let _syncRecoveryId = 0;
  // The hidden words and HLE state sent ahead of the state being assembled.
  let _syncExtras = null;
  let _syncFrame = 0; // frame number of incoming sync
  let _syncIsFull = true; // true=full state, false=XOR delta
  let _syncChunkTimeoutTimer = null;
  // Restarts the chunk deadline of the transfer being received; null when none is.
  let _rearmSyncChunkDeadline = null;
  let _syncChunkSessionId = 0;
  let _syncLastChunkProgressLogAt = 0;
  // Guest: a transfer is given up when no chunk of it has arrived for this
  // long (I1), counted from its header and again from each chunk. A deadline
  // on the whole state gave up transfers that were still arriving: paced,
  // 1.4 MB needs more than 3 s on a link below about 3.9 Mbit/s, and the host
  // then went on pacing the transfer the guest had dropped, its inputs
  // queued behind it (specs/tick_deadlines.qnt,
  // aTransferMakingProgressIsNotAbandoned, noChunkForATransferTheGuestDropped).
  const SYNC_CHUNK_TIMEOUT_MS = 3000;
  // Host: a state chunk waits for the channel to hold less than
  // SYNC_SEND_LOW_WATER bytes (polled), at most SYNC_SEND_STALL_MS each (I1;
  // sendSyncChunks). Four 64 KB chunks: the host's inputs never queue behind
  // more than that (0.4 s at 5 Mbit/s), and a page whose main thread is busy
  // still moves each chunk well inside the guest's 3 s chunk timeout. With one
  // chunk, each took two or three turns of the main thread: about 250 ms in
  // the test container, 6 s for a state.
  const SYNC_SEND_LOW_WATER = 4 * 64000;
  const SYNC_SEND_POLL_MS = 5;
  const SYNC_SEND_STALL_MS = 15000;
  const SOCKET_SYNC_B64_SOFT_LIMIT = 3900000;
  let _lastResyncTime = 0; // timestamp of last resync request (10s cooldown)
  let _resyncRequestInFlight = false; // true while an explicit sync-request is in transit — prevents stacking
  // I1: the request's own deadline. The host answers one request per guest
  // every _SYNC_REQUEST_COOLDOWN_MS and drops the rest without a word; the
  // flag above was then cleared only by a state that was not coming, and the
  // guest never asked again (specs/resync_flow.qnt). Longer than the host's
  // rate limit plus its capture deadline, so an answer on its way is not cut.
  let _resyncRequestSentAt = 0;
  const RESYNC_REQUEST_TIMEOUT_MS = 8000;
  // A "now" request (no target frame: a reconnect, a network change, a tab
  // shown again, a missing delta base, the socket fallback, the boot sync,
  // the input stall's) is sent because this guest's state is known to be
  // wrong. It can go unanswered: the host
  // drops a request inside its rate limit, a channel can lose it, and the
  // guest drops an older request's answer that would take it back. Its
  // deadline let it go and asked nothing, so the guest ran on with the state
  // it had asked to replace (specs/resync_reask.qnt,
  // anOwedResyncIsNotForgotten). The resync stays owed until a host state is
  // applied (applySyncState); the deadline asks again, at most
  // RESYNC_MAX_ASKS_AGAIN times, then gives up visibly (RESYNC-REASK-GIVEUP).
  // The late joiner's lost-host resync has its own bound and goes first.
  // A request at a frame (peer recovery) owes the resync just the same: when
  // its answer was lost it was let go on the strength of a desync check that
  // no longer sends anything (no page sends `sync-hash:`), and the guest
  // stayed desynced for the rest of the match (aResyncAskedForIsNotForgotten,
  // coordinatedAnswerLostTest).
  let _owedResync = false;
  let _owedResyncAsksAgain = 0;
  const RESYNC_MAX_ASKS_AGAIN = 2;
  // A host state from before this guest's frame is caught up from: applied,
  // and the frames up to the guest's run again (_startCatchUp). Each frame
  // run again costs emulator time with the canvas held, less than a frame
  // shown at the game's pace costs on a page that keeps up with the game. 10 s
  // covers the answer to the guest's own request up to its deadline (8 s,
  // RESYNC_REQUEST_TIMEOUT_MS); a state further back is not applied
  // (SYNC-TOO-OLD-DROPPED) and an owed resync is asked for again
  // (specs/resync_flow.qnt, MAX_CATCH_UP).
  const MAX_CATCH_UP_FRAMES = 600;
  // An answer whose chunks are all in is decoded off the main thread (the
  // worker decompresses it and, for a delta, XORs it) before it is held: the
  // deadline does not count meanwhile, or it lets the request go while its
  // answer is on its way, and asking again would make that answer an older
  // request's (theDecodedAnswerIsNotCut). I1: for at most
  // SYNC_DECODE_GRACE_MS from the newest decode's start, so a worker reply
  // that never comes does not hold the deadline off for good.
  let _syncDecodes = 0;
  let _syncDecodeStartedAt = 0;
  const SYNC_DECODE_GRACE_MS = 10000;
  const _decodingSyncAnswer = async (decode) => {
    _syncDecodes++;
    _syncDecodeStartedAt = performance.now();
    try {
      return await decode();
    } finally {
      _syncDecodes--;
    }
  };
  // The deadline's step is resyncDeadlineStep (web/src/resync-request.ts,
  // proved): wait, or let the request go and then hand a late joiner to its
  // lost-host step, ask again for an owed resync, stop asking, or nothing.
  const _checkResyncRequestDeadline = () => {
    if (!_resyncRequestInFlight) return;
    if (_reconnectAnswerDebt && _reconnectAnswerScopeCurrent(_reconnectAnswerDebt.scope)) return;
    const now = performance.now();
    // An answer arriving or held, or a coordinated target, has its own deadline.
    const answerComing = _syncExpected > 0 || !!_pendingResyncState || _syncTargetFrame > 0;
    const decoding = _syncDecodes > 0;
    const decodingForMs = decoding ? now - _syncDecodeStartedAt : 0;
    const waitedMs = now - _resyncRequestSentAt;
    const step = window.KNCore.resyncRequest.resyncDeadlineStep(
      _resyncRequestInFlight,
      answerComing,
      decoding,
      decodingForMs,
      SYNC_DECODE_GRACE_MS,
      waitedMs,
      RESYNC_REQUEST_TIMEOUT_MS,
      _lateJoinLostHost,
      _owedResync,
      _owedResyncAsksAgain,
      RESYNC_MAX_ASKS_AGAIN,
    );
    if (step === 'noRequest' || step === 'wait') return;
    _resyncRequestInFlight = false;
    _syncLog(
      `RESYNC-REQUEST-TIMEOUT f=${_frameNum} waitedMs=${Math.round(waitedMs)} ` +
        `decoding=${decoding ? Math.round(decodingForMs) : 'no'} step=${step} — no state came`,
    );
    // A late joiner still behind the host asks again (bounded there).
    if (step === 'lostHost') _resyncAfterLostHost('resync request timed out');
    else if (step === 'askAgain') _askAgainForOwedResync();
    else if (step === 'stopAsking') _stopAskingForOwedResync('its asks again went unanswered');
  };
  const RESYNC_DEADLINE_POLL_MS = 250;
  let _resyncDeadlineTimer = null;
  const _cancelResyncDeadline = () => {
    if (_resyncDeadlineTimer !== null) clearTimeout(_resyncDeadlineTimer);
    _resyncDeadlineTimer = null;
  };

  let _recoveryVisibilityChangedAt = 0;
  // Count only the continuously visible part of a delayed wake.
  const _foregroundRecoveryGap = (from, now) =>
    typeof document !== 'undefined' && document.hidden
      ? 0
      : Math.max(0, now - Math.max(from, _recoveryVisibilityChangedAt));

  const _scheduleResyncDeadline = (requestId) => {
    _cancelResyncDeadline();
    const dueAt = performance.now() + RESYNC_DEADLINE_POLL_MS;
    _resyncDeadlineTimer = setTimeout(() => {
      if (_resyncRequestId !== requestId) return;
      _resyncDeadlineTimer = null;
      if (!_resyncRequestInFlight) return;
      // Credit a stalled browser, measured against this timer's own wakeup.
      // Hidden pages can process messages despite intentionally slower timers.
      const now = performance.now();
      const lateBy = _foregroundRecoveryGap(dueAt, now);
      if (lateBy >= LOCAL_FREEZE_CREDIT_MS) {
        _resyncRequestSentAt = Math.min(now, _resyncRequestSentAt + lateBy);
      }
      if (
        _phase === PHASE_RUNNING &&
        !_checkpoint?.busy &&
        !(_config?.matchReturn && !_config.matchReturn.playing) &&
        !(_playerSlot > 0 && !_isSpectator && _lastUsersUpdated?.hostReturnDeadline && !hostGameConnected())
      ) {
        _checkResyncRequestDeadline();
      }
      if (_resyncRequestInFlight && _resyncRequestId === requestId) _scheduleResyncDeadline(requestId);
    }, RESYNC_DEADLINE_POLL_MS);
  };

  const _stopAskingForOwedResync = (why) => {
    const asks = _owedResyncAsksAgain;
    _owedResync = false;
    _owedResyncAsksAgain = 0;
    _syncLog(`RESYNC-REASK-GIVEUP f=${_frameNum}: ${why} (asked again ${asks}/${RESYNC_MAX_ASKS_AGAIN})`);
    KNEvent('resync-reask-giveup', 'No resync from the host after asking again', { asks, why });
  };
  // The owed resync, asked for again: a full state, now, on the channel to
  // the host, or over the socket when that channel is not open.
  const _askAgainForOwedResync = () => {
    if (!_owedResync || _playerSlot === 0 || _phase !== PHASE_RUNNING) return;
    _owedResyncAsksAgain++;
    const ask = `${_owedResyncAsksAgain}/${RESYNC_MAX_ASKS_AGAIN}`;
    const debt = _reconnectAnswerDebt?.id === _resyncRequestId ? _reconnectAnswerDebt : null;
    _setLastSyncState(null, 'resync-reask');
    _clearSyncTarget();
    const hostDc = Object.values(_peers).find((p) => p.slot === 0)?.dc;
    if (hostDc?.readyState === 'open') {
      const requestId = _beginResyncRequest(-1, true);
      try {
        _sendResyncRequest(hostDc, requestId, 'sync-request-full');
        if (debt?.status === 'waiting' && _reconnectAnswerScopeCurrent(debt.scope)) debt.id = requestId;
        _syncLog(`RESYNC-REASK f=${_frameNum} ask=${ask}: sent sync-request-full to the host`);
        return;
      } catch (e) {
        _resyncRequestInFlight = false;
        _syncLog(`RESYNC-REASK f=${_frameNum} ask=${ask}: channel send failed: ${e}`);
      }
    }
    if (_requestSocketFullResync('resync-reask', true)) {
      if (debt?.status === 'waiting' && _reconnectAnswerScopeCurrent(debt.scope)) debt.id = _resyncRequestId;
      _syncLog(`RESYNC-REASK f=${_frameNum} ask=${ask}: sent over the socket`);
      return;
    }
    // Nothing could carry it, and with no request out no deadline comes
    // back here: stop now, visibly. A reconnect asks afresh.
    _stopAskingForOwedResync('no channel to the host could carry the ask');
  };
  // Each request has a number and the state that answers it carries that
  // number (specs/resync_flow.qnt, ANSWERS_CARRY_REQUEST). A request can be
  // given up on while its answer is on the way (the deadline above, or a
  // reconnect asking again over it); without the number that late answer
  // ended the newer request and was applied at the newer request's target.
  // 0 = none: a state the host sent for its own reasons carries no number.
  let _resyncRequestId = 0; // page-lifetime counter: an old socket answer may outlive a match
  // The host numbers its answers: learned from the first numbered one. Until
  // then (a host on a version that does not) an unnumbered state ends the
  // request as it always did, or the flag would only clear at its deadline.
  let _hostNumbersAnswers = false;
  let _syncAnswerFor = 0; // the request the state being assembled answers
  // The frame the newest request named (-1 = it named none). A late answer
  // from before it is dropped whether or not the target is still live: the
  // target's deadline gives the target up, not the frame the guest asked at
  // (specs/resync_flow.qnt, lateAndBehind).
  let _resyncRequestAt = -1;
  // Exact protected answer, independent of generic resync bookkeeping.
  let _reconnectAnswerDebt = null;
  let _stopReconnectAnswerClock = null;
  const _cancelReconnectAnswerClock = () => {
    const stop = _stopReconnectAnswerClock;
    _stopReconnectAnswerClock = null;
    stop?.();
  };
  const _armReconnectAnswerClock = (debt) => {
    _cancelReconnectAnswerClock();
    const stop = window.KNCore.startEvery(() => {
      if (_stopReconnectAnswerClock !== stop) return;
      if (_reconnectAnswerDebt !== debt || !_reconnectAnswerScopeCurrent(debt.scope) || _phase !== PHASE_RUNNING) {
        if (_reconnectAnswerDebt === debt) _reconnectAnswerDebt = null;
        _cancelReconnectAnswerClock();
        return;
      }
      if (
        _checkpoint?.busy ||
        (_config?.matchReturn && !_config.matchReturn.playing) ||
        (_lastUsersUpdated?.hostReturnDeadline && !hostGameConnected())
      )
        return;
      _checkReconnectAnswerDebt();
      if (_stopReconnectAnswerClock === stop && debt.status !== 'waiting') _cancelReconnectAnswerClock();
    }, RESYNC_DEADLINE_POLL_MS);
    _stopReconnectAnswerClock = stop;
  };
  const _reconnectAnswerScope = (key, peer = _peers[key]) => {
    if (!peer || peer.slot !== 0 || _peers[key] !== peer || !KNState.matchId) return null;
    return { key, peer, matchId: KNState.matchId, epoch: _syncQueueEpoch, gen: _syncQueueGen[key] || 0 };
  };
  const _reconnectAnswerScopeCurrent = (scope) =>
    !!scope &&
    scope.matchId === KNState.matchId &&
    scope.epoch === _syncQueueEpoch &&
    scope.gen === (_syncQueueGen[scope.key] || 0) &&
    _peers[scope.key] === scope.peer &&
    scope.peer.slot === 0;
  const _startsReconnectAnswerDebt = (key, peer, id) => {
    const scope = _reconnectAnswerScope(key, peer);
    if (!scope) return;
    const old = _reconnectAnswerDebt;
    const absolute =
      old && old.scope.matchId === scope.matchId && old.scope.epoch === scope.epoch
        ? old.absolute
        : performance.now() + (RESYNC_MAX_ASKS_AGAIN + 1) * RESYNC_REQUEST_TIMEOUT_MS + SYNC_DECODE_GRACE_MS;
    const status = absolute === old?.absolute && old.status === 'unresolved' ? 'unresolved' : 'waiting';
    _reconnectAnswerDebt = { scope, id, absolute, status, attempts: 0, retryAt: 0 };
    if (status === 'waiting') {
      _transmitReconnectProofRequest(_reconnectAnswerDebt);
      _armReconnectAnswerClock(_reconnectAnswerDebt);
    }
  };
  const _transmitReconnectProofRequest = (debt) => {
    debt.attempts++;
    debt.retryAt = performance.now() + RESYNC_REQUEST_TIMEOUT_MS;
    const dc = debt.scope.peer.dc;
    try {
      if (dc?.readyState === 'open') {
        dc.send(RECONNECT_PROOF_REQUEST + ':' + debt.id);
      } else if (socket?.connected) {
        _signalSocket.emit('data-message', {
          type: RECONNECT_PROOF_REQUEST + '-socket',
          targetSid: debt.scope.key,
          requesterSid: socket.id,
          matchId: debt.scope.matchId,
          requestId: debt.id,
        });
      }
    } catch (_) {
      // A failed send is not permission to send a legacy request.
    }
  };
  const _readReconnectAnswer = (answerFor, scope, proofFor) => {
    const debt = _reconnectAnswerDebt;
    return (
      !!debt &&
      debt.status === 'waiting' &&
      answerFor > 0 &&
      proofFor === answerFor &&
      answerFor === debt.id &&
      _reconnectAnswerScopeCurrent(scope) &&
      scope.key === debt.scope.key &&
      scope.peer === debt.scope.peer &&
      scope.gen === debt.scope.gen &&
      scope.epoch === debt.scope.epoch &&
      performance.now() < debt.absolute
    );
  };
  const _finishReconnectAnswer = (answerFor, scope, aligned, proofFor) => {
    if (!aligned || !_readReconnectAnswer(answerFor, scope, proofFor)) return;
    _reconnectAnswerDebt = null;
    _cancelReconnectAnswerClock();
    _syncLog('RECONNECT-ANSWER-APPLIED f=' + _frameNum + ' request=' + answerFor);
  };
  const _checkReconnectAnswerDebt = () => {
    const debt = _reconnectAnswerDebt;
    if (!debt || debt.status !== 'waiting') return;
    if (!_reconnectAnswerScopeCurrent(debt.scope)) {
      _reconnectAnswerDebt = null;
      return;
    }
    const now = performance.now();
    if (now < debt.absolute) {
      const pending = _pendingResyncState;
      const received = _readReconnectAnswer(pending?.answerFor, pending?.answerScope, pending?.proofFor);
      if (!received && now >= debt.retryAt && debt.attempts <= RESYNC_MAX_ASKS_AGAIN) {
        debt.id = _beginResyncRequest(-1, true);
        _transmitReconnectProofRequest(debt);
      }
      return;
    }
    debt.status = 'unresolved';
    _syncLog('RECONNECT-ANSWER-UNRESOLVED f=' + _frameNum + ' request=' + debt.id);
    KNEvent('resync-reask-giveup', 'Could not confirm recovery after reconnecting', {
      kind: 'reconnect-answer-unresolved',
    });
    _config?.onToast?.('Could not confirm game recovery after reconnecting.');
  };

  const _guestAllowsReconnectState = (answerFor, answerScope, proofFor) => {
    if (answerScope && !_reconnectAnswerScopeCurrent(answerScope)) return false;
    const debt = _reconnectAnswerDebt;
    if (debt && _reconnectAnswerScopeCurrent(debt.scope) && !_readReconnectAnswer(answerFor, answerScope, proofFor)) {
      _syncLog('RECONNECT-OPAQUE-STATE-HELD answer=' + answerFor);
      return false;
    }
    return true;
  };
  // A reconnect receipt is neither a transport ACK nor a pending input.
  const _hostReconnectDebts = new Map();
  let _unverifiedHostMatch = null;
  const _hostDebtIsCurrent = (debt) => debt.epoch === _syncQueueEpoch && debt.matchId === KNState.matchId;
  const _hostMatchUnverified = () => !!_unverifiedHostMatch && _unverifiedHostMatch.matchId === KNState.matchId;
  const _setHostMatchUnverified = (matchId, reason) => {
    if (!matchId || matchId !== KNState.matchId || _hostMatchUnverified()) return false;
    _unverifiedHostMatch = { matchId, reason };
    ++_hostReconnectFenceVersion;
    _deferredPhantomRecovery.clear();
    return true;
  };
  const _markHostMatchUnverified = (debt, reason) => {
    if (!_hostDebtIsCurrent(debt) || debt.historyProven || debt.lastHandoffId) return;
    if (_setHostMatchUnverified(debt.matchId, reason)) _config?.onMatchIntegrityUnverified?.(_unverifiedHostMatch);
  };
  const _forgetHostReconnectDebt = (debt) => {
    if (_hostDebtIsCurrent(debt) && !debt.historyProven && !debt.lastHandoffId) {
      // A future roster cut cannot correct a historical input.
      let oldest = debt.from;
      const through = Math.max(debt.through, _frameNum - 1 - DELAY_FRAMES);
      while (oldest <= through && debt.receipts.has(oldest)) oldest++;
      const mod = _hostReconnectNative();
      if (
        debt.status === 'unresolved' ||
        oldest <= through ||
        mod?._kn_get_failed_rollbacks?.() !== debt.failed ||
        mod?._kn_get_replay_depth?.() !== 0 ||
        mod?._kn_peek_pending_rollback?.() !== -1
      )
        _markHostMatchUnverified(debt, 'participant left before input recovery was verified');
    }
    _hostReconnectDebts.delete(debt.slot);
  };
  const _hostAuthoredReceipts = new Map();
  const _deferredPhantomRecovery = new Map();
  const _hostInputAuthor = (sid, peer) =>
    _playerSlot === 0 && _peers[sid] === peer && _reconnectProofStatus(sid) === true
      ? { sid, peer, matchId: KNState.matchId, epoch: _syncQueueEpoch, gen: _syncQueueGen[sid] || 0 }
      : null;
  let _hostReconnectFenceVersion = 0;
  const _hostReconnectNative = () => window.EJS_emulator?.gameManager?.Module;
  let _checkpoint = null;
  let _checkpointBootInput = null;
  let _checkpointRoute = null;
  let _checkpointFloor = 0;
  const _unsafeCheckpointRoutes = new Map();
  const _checkpointMod = _hostReconnectNative;
  const _pinCheckpointRoute = (key, peer) => ({ key, peer, dc: peer.dc, gen: _syncQueueGen[key] || 0 });
  const _checkpointRouteCurrent = (route) =>
    !route ||
    (_peers[route.key] === route.peer &&
      route.gen === (_syncQueueGen[route.key] || 0) &&
      route.peer.dc === route.dc &&
      route.dc?.readyState === 'open');
  const _checkpointReturning = (id) => {
    const scope = _reconnectAnswerDebt?.scope;
    if (!scope || !_readReconnectAnswer(id, scope, id) || scope.peer.dc?.readyState !== 'open') return false;
    _checkpointRoute = _pinCheckpointRoute(scope.key, scope.peer);
    return true;
  };
  const _checkpointScope = () => {
    if (_hostMatchUnverified()) return null;
    if (
      !_syncEnabled ||
      _isSpectator ||
      _demoMode ||
      !RB_TRUE_ROLLBACK ||
      !socket?.connected ||
      !socket.id ||
      !KNState.matchId ||
      !_config?.romHash
    )
      return null;
    // A guest can execute frame zero before the host roster arrives. Capture
    // against the negotiated start group, then require the authoritative
    // roster to match it before admitting any recovery.
    const slots = _activeRoster ?? new Set([_playerSlot, ..._startGroupPeers().map(([, peer]) => peer.slot)]);
    if (slots.size < 3 || slots.size > 4) return null;
    const members = [];
    for (const slot of [...slots].sort()) {
      if (_admissionInputFloor(slot) > 0 || _cutGoverns(slot)) return null;
      if (slot === _playerSlot) {
        members.push({ slot, sid: socket.id });
        continue;
      }
      const entry = _peerEntryForSlot(slot);
      if (
        !entry ||
        _isPeerPendingLateJoin(...entry) ||
        entry[1].synthetic ||
        entry[1]._intentionalLeave ||
        !_checkpointCaps.has(_currentSid(entry[0]))
      )
        return null;
      members.push({ slot, sid: _currentSid(entry[0]) });
    }
    const core = window._knCoreHash || window._knCoreWorkerHash;
    if (!core || _lastControllerPresentMask !== _rosterControllerMask(members.map((p) => p.slot))) return null;
    return {
      match: KNState.matchId,
      members,
      mask: members.reduce((m, p) => m | (1 << p.slot), 0),
      fingerprint: JSON.stringify([core, _config.romHash, KN_INPUT_MODEL]),
    };
  };
  const _checkpointAligned = () => {
    const m = _checkpointMod();
    return (
      _useCRollback &&
      _hasKnSync &&
      !!m &&
      m._kn_get_frame() === _frameNum &&
      m._kn_get_replay_depth() === 0 &&
      m._kn_peek_pending_rollback() < 0
    );
  };
  const _readCheckpointCore = (frame) => {
    const m = _checkpointMod();
    ensureSyncBuffer();
    if (!_syncBufPtr || !m?._kn_sync_read) return null;
    const n = m._kn_sync_read(_syncBufPtr, _syncBufSize);
    const extra = _captureResyncExtras(m),
      fifo = _captureAudioFifoState(m);
    if (n <= 0 || n > _syncBufSize || !extra.hiddenWords || !extra.hle || (_isSmashRemix() && !fifo)) return null;
    return {
      frame,
      bytes: m.HEAPU8.slice(_syncBufPtr, _syncBufPtr + n),
      hidden: Uint32Array.from(extra.hiddenWords),
      hle: extra.hle,
      fifo: Uint32Array.from(fifo ?? []),
    };
  };
  const _checkpointCapture = () => {
    if (!_checkpointAligned()) return null;
    return _executionTiming ? _executionTiming.capture(_frameNum, _readCheckpointCore) : _readCheckpointCore(_frameNum);
  };
  const _captureMatchCore = (frame) => {
    const s = _readCheckpointCore(frame);
    const sram = s && _captureSaveRam(_checkpointMod());
    return sram ? { ...s, sram } : null;
  };
  const _installMatchRam = (sram, guest) => {
    const m = _checkpointMod();
    if (!_writeSaveRam(m, sram, 'saved game', guest)) return false;
    const loaded = _captureSaveRam(m);
    return loaded && loaded.length === sram.length && loaded.every((v, i) => v === sram[i]);
  };
  const _writeCheckpointCore = (s, manual) => {
    const m = _checkpointMod();
    ensureSyncBuffer();
    if (!_syncBufPtr || s.bytes.length > _syncBufSize) return false;
    m.HEAPU8.set(s.bytes, _syncBufPtr);
    if (m._kn_sync_write(_syncBufPtr, s.bytes.length) !== 0) return false;
    if (manual) recaptureManualRunner(m, 'verified checkpoint');
    if (
      !_restoreHiddenStateWords(m, s.hidden, 'checkpoint') ||
      !_restoreHleState(m, s.hle, 'checkpoint') ||
      (s.fifo.length && !_restoreAudioFifoState(m, s.fifo, 'checkpoint'))
    )
      return false;
    if (manual) {
      m._kn_set_frame(s.frame);
      _frameNum = KNState.frameNum = s.frame;
    }
    const loaded = _readCheckpointCore(s.frame);
    if (
      !loaded ||
      !['bytes', 'hidden', 'hle', 'fifo'].every(
        (k) => s[k].length === loaded[k].length && s[k].every((v, i) => v === loaded[k][i]),
      )
    )
      return false;
    return true;
  };
  const _checkpointInstall = (s) => {
    if (!_checkpointAligned() || !_writeCheckpointCore(s, true)) return false;
    const m = _checkpointMod();
    _clearPendingCInputs('checkpoint install');
    window.KNDesync?.forgetFrom(s.frame);
    _rbCheckBook?.forgetFrom(s.frame);
    _trainingCapture?.rewind(s.frame);
    _setReplayFullHeadless(m, true, 'checkpoint');
    _setReplayAudioOutputSkip(m, true, 'checkpoint');
    return true;
  };
  const _inputFromTuple = ([buttons, lx, ly, cx, cy]) => ({ buttons, lx, ly, cx, cy });
  const _checkpointReplay = (step) => {
    const m = _checkpointMod();
    if (!_checkpointAligned() || _frameNum !== step.frame) return false;
    for (let slot = 0; slot < 4; slot++) writeInputToMemory(slot, 0);
    _checkpoint.slots.forEach((slot, i) => writeInputToMemory(slot, _inputFromTuple(step.inputs[i])));
    m._kn_reset_audio?.();
    _syncRNGSeed(m, _frameNum);
    if (!_runStepOneFrame('checkpoint replay')) return false;
    _syncRNGSeed(m, _frameNum);
    _frameNum = KNState.frameNum = m._kn_post_tick();
    return _frameNum === step.frame + 1;
  };
  // Rebind RNG after startup or checkpoint recovery resets the ring.
  const _configureRollbackMemory = (rngMod) => {
    if (rngMod) _initRNGSync(rngMod);
    if (_rngPatched && _rdramBase && rngMod?._kn_set_rng_sync) {
      const rngPtr = _rdramBase + KN_RNG_SEED_RDRAM;
      const rngAltPtr = _rdramBase + KN_RNG_ALT_SEED_RDRAM;
      rngMod._kn_set_rng_sync(_rngSeed, rngPtr, rngAltPtr);
      _syncLog(`C-ROLLBACK RNG sync configured: seed=0x${_rngSeed.toString(16)}`);
    }
  };
  const _configureInputPredictor = (mod, trueRollback) => {
    const game = _config?.gameId;
    const eligible =
      trueRollback && !_config?.lockstep && !_isSpectator && (game === 'ssb64' || game === 'smash-remix');
    const model = eligible ? _config?.neuralPredictor : undefined;
    if (window.KNCore.play.configureNeuralPredictor(mod, model)) _syncLog('C-ROLLBACK input predictor=neural-beta');
  };
  const _checkpointPrepare = (r, rows) => {
    const m = _checkpointMod();
    if (!_checkpointAligned() || _frameNum !== r) return false;
    _clearPendingCInputs('checkpoint install');
    // Rebuild the prediction ring. No pre-checkpoint save can service a new rollback.
    _drainCDebugLog();
    m._kn_rollback_init(_rbRollbackMax, DELAY_FRAMES, _playerSlot, rb_numPlayers);
    _cDebugLogLastLen = 0;
    _cDebugLogDropped = 0;
    _rbLastFailedRollbacks = 0;
    _configureRollbackMemory(m);
    recaptureManualRunner(m, 'checkpoint ring');
    const { trueRollback } = _localRollbackCaps();
    m._kn_set_true_rollback(trueRollback ? 1 : 0);
    _configureInputPredictor(m, trueRollback);
    m._kn_set_frame(r);
    for (const [slot, inputs] of rows) {
      for (let tag = Math.max(0, r - DELAY_FRAMES - 1); tag < r; tag++) {
        const tuple = inputs.get(tag);
        if (!tuple) return false;
        const value = _inputFromTuple(tuple);
        if (slot === _playerSlot) _localInputs[tag] = value;
        else (_remoteInputs[slot] ??= {})[tag] = value;
        _feedCInput(m, slot, tag, value);
        const applied = _rbGetInput(m, slot, tag);
        if (applied === KNShared.ZERO_INPUT || !_inputEq(applied, value)) return false;
      }
    }
    return _checkpointAligned();
  };
  const _checkpointResume = (r, values, run) => {
    const m = _checkpointMod();
    _setReplayFullHeadless(m, false, 'checkpoint');
    _setReplayAudioOutputSkip(m, false, 'checkpoint');
    _checkpointFloor = r;
    if (_playerSlot === run.returning)
      _finishReconnectAnswer(run.request, _reconnectAnswerDebt?.scope, true, run.request);
    _syncQueueEpoch++;
    _syncSendChains = {};
    _syncChainMovedAt = {};
    _hostReconnectFenceVersion++;
    _hostReconnectDebts.clear();
    _cancelHostReconnectClock();
    _hostAuthoredReceipts.clear();
    _deferredPhantomRecovery.clear();
    _pendingResyncState = null;
    _cancelGuestRecoveryClock();
    _resyncRequestInFlight = false;
    _owedResync = false;
    _owedResyncAsksAgain = 0;
    _clearLifecycleResyncGuard('verified checkpoint');
    _setLastSyncState(null, 'verified checkpoint');
    // Authored checkpoint inputs establish the confirmed frame and its time.
    // Saved-match placeholders use the input channel for confirmation.
    const verifiedAt = run.returning > 0 ? performance.now() : null;
    if (verifiedAt !== null) _lastRemoteFrame = r;
    for (const [slot, tuple] of values) {
      const value = _inputFromTuple(tuple);
      if (slot === _playerSlot) _localInputs[r] = value;
      else {
        // The verified replay already applied inputs before r - DELAY_FRAMES.
        _settleInputsBefore(slot, r);
        (_remoteInputs[slot] ??= {})[r] = value;
        // A phantom still needs live input to re-enter pacing.
        if (verifiedAt !== null && !_peerPhantom[slot]) {
          _lastRemoteFramePerSlot[slot] = r;
          _peerLastAdvanceTime[slot] = verifiedAt;
        }
      }
      _feedCInput(m, slot, r, value);
    }
    _unsafeCheckpointRoutes.clear();
    _checkpointRoute = null;
    _resyncRequestAt = -1;
    _clearSyncTarget();
    _scheduledSyncRequests = [];
    _cancelScheduledSyncClock();
    _followUpWatches.clear();
    _directAnswerNewest.clear();
    _lastAppliedSyncHostFrame = Math.max(_lastAppliedSyncHostFrame, r);
    _syncMismatchStreak = 0;
    _lastResyncTime = performance.now();
    setStatus('Connected -- game on!', 'resumed');
    _syncLog(`RESYNC-INPUTS f=${r} verified checkpoint request=${run.request}`);
  };
  let _savedGame = null;
  let _saveDue = 0;
  let _pendingSave = null;
  let _saveWriting = false;

  const _matchSaveRuntime = () => {
    const { inputModel, trueRollback, stateBackend } = _localRollbackCaps();
    return JSON.stringify([inputModel, trueRollback, stateBackend]);
  };
  const _matchSaveScope = (id) => window.KNCore.matchSave.scope(_config, window._knCoreHash, id);
  const _saveMembersPresent = (scope) => {
    if (_isSpectator || !scope || _demoMode || !socket?.connected || _hostMatchUnverified()) return false;
    const slots = scope.roster.flatMap((pid, i) => (pid ? [i] : []));
    return (
      _ownPlayerId === scope.roster[_playerSlot] &&
      (!_activeRoster || (_activeRoster.size === slots.length && slots.every((i) => _activeRoster.has(i)))) &&
      slots.every((slot) => {
        if (slot === _playerSlot) return true;
        const entry = _peerEntryForSlot(slot);
        return (
          entry &&
          _knownPlayers[entry[0]]?.persistentId === scope.roster[slot] &&
          entry[1].dc?.readyState === 'open' &&
          !_peerPhantom[slot] &&
          !_isPeerPendingLateJoin(...entry) &&
          !entry[1].synthetic &&
          !entry[1]._intentionalLeave
        );
      })
    );
  };

  const _saveOwnerInput = (slot, tag) => {
    const value = (slot === _playerSlot ? _localInputs : _remoteInputs[slot])?.[tag];
    return value && value !== KNShared.ZERO_INPUT ? _ownerTuple(value) : null;
  };
  const _saveWitnesses = (m, scope) => {
    if (_liveStateConfirmed(m)) return [];
    const end = _frameNum - DELAY_FRAMES - 1;
    const start = Math.max(0, end - KN_MAX_VISIBLE_ROLLBACK_DEPTH - DELAY_FRAMES);
    if (_pendingCInputs.some((i) => i.frame < start)) return null;
    const samples = [];
    for (let slot = 1; slot < scope.roster.length; slot++) {
      if (!scope.roster[slot]) continue;
      for (let tag = Math.max(_inputFloor(slot), start); tag <= end; tag++) {
        const applied = _rbGetInput(m, slot, tag);
        if (applied === KNShared.ZERO_INPUT) return null;
        samples.push({ slot, tag, applied: _ownerTuple(applied) });
      }
    }
    return samples;
  };
  // SRAM and all emulator sections belong to one frame. The host can be ahead of the
  // authoritative inputs for it; retain the state only when every prediction was exact.
  const _sampleMatchSave = (m) => {
    if (_playerSlot !== 0 || _isSpectator || _saveWriting || !_config?.matchId) return;
    const now = Date.now();
    if (!_pendingSave && now < _saveDue) return;
    const store = window.KNCore.matchSave;
    if (!_pendingSave) {
      _saveDue = now + 400;
      const scope = _matchSaveScope(_config.matchId);
      if (
        !_activeRoster ||
        _frameNum <= DELAY_FRAMES + 1 ||
        !_saveMembersPresent(scope) ||
        !_checkpointAligned() ||
        _checkpoint?.busy ||
        (m._kn_get_clobbered_predictions?.() ?? 0) !== 0 ||
        m._kn_get_failed_rollbacks?.() !== 0
      )
        return;
      const witnesses = _saveWitnesses(m, scope);
      if (!witnesses) return;
      const snapshot = _captureMatchCore(_frameNum);
      if (!snapshot) return;
      _pendingSave = {
        witnesses,
        scope,
        capturedAt: now,
        frame: _frameNum,
        rngSeed: _rngSeed,
        inputRuntime: _matchSaveRuntime(),
        delay: DELAY_FRAMES,
        snapshot,
      };
    }
    const save = _pendingSave;
    if (now - save.capturedAt > 1000 || !_saveMembersPresent(save.scope) || DELAY_FRAMES !== save.delay) {
      _pendingSave = null;
      return;
    }
    const confirmed = store.confirmInputs(save.witnesses, _saveOwnerInput);
    if (confirmed === 'changed' || m._kn_get_failed_rollbacks() !== 0) {
      _pendingSave = null;
      return;
    }
    if (confirmed === 'waiting') return;
    const rows = [];
    for (const [slot, pid] of save.scope.roster.entries()) {
      if (!pid) continue;
      const row = [];
      for (let tag = save.frame - save.delay - 1; tag < save.frame; tag++) {
        const input = _saveOwnerInput(slot, tag);
        if (!input) return;
        row.push(input);
      }
      rows.push([slot, row]);
    }
    const generation = _sessionId;
    delete save.witnesses;
    _pendingSave = null;
    _saveWriting = true;
    _saveDue = now + store.cadence;
    store
      .write({ ...save, rows }, () => generation === _sessionId && _phase === PHASE_RUNNING)
      .catch((e) => _syncLog('Match save unavailable: ' + e))
      .finally(() => {
        if (generation === _sessionId) _saveWriting = false;
      });
  };
  const _returnFailed = (reason) => {
    if (!_config?.matchReturn?.fail()) return;
    _syncLog('Match return failed: ' + reason);
    KNEvent('start-fail', 'Saved game could not resume', { reason, frame: _frameNum });
  };
  const _sendMatchSave = async () => {
    const config = _config;
    try {
      const scope = _matchSaveScope(config.resumeFromMatchId);
      if (!scope) throw new Error('Missing original game identity');
      if (!_saveMembersPresent(scope)) throw new Error('Original players unavailable at save transfer');
      const save = await window.KNCore.matchSave.load(scope);
      if (!save) throw new Error('No compatible saved game');
      const { snapshot, ...returnState } = save;
      const [state, ram] = await Promise.all([
        compressAndEncode(snapshot.bytes.slice()),
        compressAndEncode(snapshot.sram.slice()),
      ]);
      if (config !== _config) return;
      _savedGame = save;
      _emitSaveStateToPlayers({
        type: 'save-state',
        matchId: config.matchId,
        returnState,
        frame: save.frame,
        stateFormat: 'match-return',
        data: state.data,
        saveRam: ram.data,
        hiddenWords: Array.from(snapshot.hidden),
        audioFifo: Array.from(snapshot.fifo),
        ..._resyncExtrasFields({ hle: snapshot.hle }),
      });
      _markInitialStateReady();
    } catch (e) {
      if (config === _config) _returnFailed(e.message);
    }
  };
  const _receiveMatchSave = async (msg) => {
    const config = _config;
    if (msg.matchId !== config.matchId || msg.returnState?.scope?.matchId !== config.resumeFromMatchId) return;
    try {
      const scope = _matchSaveScope(config.resumeFromMatchId);
      const [bytes, sram] = await Promise.all([decodeAndDecompress(msg.data), _decodeSaveRam(msg)]);
      const snapshot = {
        bytes,
        sram,
        hidden: Uint32Array.from(msg.hiddenWords),
        fifo: Uint32Array.from(msg.audioFifo),
        hle: _resyncExtrasFromFields(msg).hle,
      };
      const save = { ...msg.returnState, snapshot };
      if (!scope || msg.frame !== save.frame || !(await window.KNCore.matchSave.verify(save, scope)))
        throw new Error('Saved game verification failed');
      if (config !== _config || _phase >= PHASE_LOCKSTEP_READY) return;
      _savedGame = save;
      _markInitialStateReady();
    } catch (e) {
      if (config === _config) _returnFailed(e.message);
    }
  };

  const _installMatchSave = () => {
    if (!_config.matchReturn.needsInstall) return;
    const config = _config,
      save = _savedGame;
    try {
      if (!save || !_saveMembersPresent(save.scope)) throw new Error('Original players unavailable');
      if (save.inputRuntime !== _matchSaveRuntime()) throw new Error('Saved emulator input settings differ');
      const s = save.snapshot;
      const rows = new Map(
        save.rows.map(([slot, inputs]) => [
          slot,
          new Map(inputs.map((value, i) => [save.frame - inputs.length + i, value])),
        ]),
      );
      if (save.delay !== DELAY_FRAMES) throw new Error('Saved input delay mismatch');
      if (!_checkpointInstall({ ...s, frame: save.frame }))
        throw new Error('Saved emulator state could not be installed');
      if (!_installMatchRam(s.sram, _playerSlot !== 0))
        throw new Error('Saved cartridge memory could not be installed');
      if (!_checkpointPrepare(save.frame, rows)) throw new Error('Saved inputs could not be installed');
      _menuStartBarrierReleased = true;
      _checkpointResume(save.frame, new Map(save.rows.map(([slot]) => [slot, [0, 0, 0, 0, 0]])), {
        returning: -1,
        request: 0,
      });
      setStatus('Waiting for everyone to resume…');
      config.matchReturn
        .ready()
        .then((released) => {
          if (config !== _config || !released) return;
          _savedGame = null;
          _resetPacingAfterLateJoin();
          setStatus('Connected -- game on!');
        })
        .catch((e) => {
          if (config === _config) _returnFailed(e.message);
        });
    } catch (e) {
      _returnFailed(e.message);
    }
  };

  const _checkpointStart = () => {
    if (_checkpoint || _frameNum !== 0 || _phase !== PHASE_RUNNING) return;
    const scope = _checkpointScope();
    if (!scope) return;
    _checkpoint = new window.KNCore.checkpoint.CheckpointRecovery(
      {
        scope: _checkpointScope,
        rosterConfirmed: () => !!_activeRoster,
        frame: () => _frameNum,
        delay: () => DELAY_FRAMES,
        safe: _checkpointAligned,
        failed: () => _checkpointMod()?._kn_get_failed_rollbacks() ?? 0,
        capture: _checkpointCapture,
        install: _checkpointInstall,
        replay: _checkpointReplay,
        prepare: _checkpointPrepare,
        first: () =>
          _ownerTuple(
            _applyExtraInputDelay(
              _cloneInput(
                _deadbandStick(window.EJS_emulator?.paused || _joinHold ? KNShared.ZERO_INPUT : readLocalInput()),
              ),
            ),
          ),
        recovering: () => {
          _networkQualityShadow?.clear();
          _pendingResyncState = null;
          setStatus('Verifying checkpoint recovery…', 'recovering');
        },
        resume: _checkpointResume,
        canReturn: _checkpointReturning,
        currentRoute: () => _checkpointRouteCurrent(_checkpointRoute),
        send: (msg) => socket.emit('data-message', msg),
        log: _syncLog,
        unresolved: () => setStatus('Verified checkpoint recovery unresolved', 'unresolved'),
      },
      scope,
      _playerSlot,
    );
    if (_checkpointBootInput?.match === scope.match && _checkpointBootInput.sid === socket.id)
      _checkpoint.journal.witness(_playerSlot, 0, _checkpointBootInput.value);
  };
  const _recordCheckpointStep = (m) => {
    if (!_checkpoint || _checkpoint.blocksInput) return;
    const tag = _frameNum - DELAY_FRAMES;
    _checkpoint.journal.executed(
      _frameNum,
      DELAY_FRAMES,
      _checkpoint.slots.map((slot) => (tag < 0 ? [0, 0, 0, 0, 0] : _ownerTuple(_rbGetInput(m, slot, tag)))),
    );
  };

  const _armHostReconnectDebt = (slot, reason, sid, wasPhantom, mod = _hostReconnectNative()) => {
    const retained = _hostReconnectDebts.get(slot);
    const old =
      (retained?.historyProven || retained?.lastHandoffId) && performance.now() >= retained.deadline ? null : retained;
    if (retained && !old) _hostReconnectDebts.delete(slot);
    const owner = _knownPlayers[sid]?.persistentId || sid;
    const sameOwner = !!old && old.owner === owner && _hostDebtIsCurrent(old);
    if (old && (!sameOwner || !_activeRoster?.has(slot))) _forgetHostReconnectDebt(old);
    if (_hostMatchUnverified()) return;
    if (
      _playerSlot !== 0 ||
      _phase !== PHASE_RUNNING ||
      !_useCRollback ||
      !_hasKnSync ||
      !sid ||
      !KNState.matchId ||
      _admissionInputFloor(slot) > 0 ||
      _cutGoverns(slot) ||
      !_activeRoster?.has(slot) ||
      _activeRoster.size < 3 ||
      (reason !== 'reconnect' && reason !== 'mesh-heal')
    ) {
      return;
    }
    if (_reconnectProofStatus(sid) !== true && !sameOwner) return;
    if ((_peerPhantom[slot] || wasPhantom) && !sameOwner) return;
    const failed = mod?._kn_get_failed_rollbacks?.();
    if (!Number.isSafeInteger(failed) || failed < 0) return;
    const edge = _frameNum - DELAY_FRAMES - KN_MAX_VISIBLE_ROLLBACK_DEPTH;
    const debt = sameOwner
      ? old
      : {
          slot,
          owner,
          matchId: KNState.matchId,
          epoch: _syncQueueEpoch,
          from: Math.max(_inputFloor(slot), edge),
          through: _frameNum - 1 - DELAY_FRAMES,
          failed,
          receipts: new Set(),
          deadline: performance.now() + (RESYNC_MAX_ASKS_AGAIN + 1) * RESYNC_REQUEST_TIMEOUT_MS,
          nextAsk: 0,
          status: 'waiting',
          request: null,
        };
    // Before JS reset, preserve only actual authored tags already drained
    // through native on the same slot. Never infer from highest received tag.
    const pending = new Set(_pendingCInputs.filter((i) => i.slot === slot).map((i) => i.frame));
    const inputs = _remoteInputs[slot];
    for (let f = Math.max(edge, debt.from); f <= _frameNum - 1 - DELAY_FRAMES; ++f) {
      const receipt = _hostAuthoredReceipts.get(slot)?.get(f);
      if (
        receipt?.author.sid === sid &&
        receipt.author.matchId === KNState.matchId &&
        receipt.author.epoch === _syncQueueEpoch &&
        receipt.author.gen === (_syncQueueGen[sid] || 0) &&
        inputs?.[f] &&
        inputs[f] !== KNShared.ZERO_INPUT &&
        !pending.has(f) &&
        _inputEq(receipt, inputs[f])
      )
        debt.receipts.add(f);
    }
    // Old request closures cannot authorize state for the replacement channel.
    debt.sid = sid;
    debt.gen = (_syncQueueGen[sid] || 0) + 1;
    debt.request = null;
    debt.lastHandoffId = 0;
    debt.historyProven = false;
    ++_hostReconnectFenceVersion;
    if (wasPhantom || _peerPhantom[slot]) {
      debt.status = 'unresolved';
      _markHostMatchUnverified(debt, 'participant became phantom');
    }
    _hostReconnectDebts.set(slot, debt);
    _armHostReconnectClock();
  };
  const _recordHostReconnectReceipt = (word) => {
    const { slot, frame, author } = word;
    const value = _remoteInputs[slot]?.[frame];
    if (
      !author ||
      !value ||
      value === KNShared.ZERO_INPUT ||
      !_inputEq(word, value) ||
      author.matchId !== KNState.matchId ||
      author.epoch !== _syncQueueEpoch ||
      author.gen !== (_syncQueueGen[author.sid] || 0) ||
      _peers[author.sid] !== author.peer ||
      author.peer.slot !== slot
    )
      return;
    const history = _hostAuthoredReceipts.get(slot) ?? new Map();
    if (history.size >= INPUT_PAST_WINDOW_FRAMES && !history.has(frame)) history.delete(history.keys().next().value);
    history.set(frame, {
      ...word,
      author: { sid: author.sid, matchId: author.matchId, epoch: author.epoch, gen: author.gen },
    });
    _hostAuthoredReceipts.set(slot, history);
    const debt = _hostReconnectDebts.get(slot);
    if (
      debt?.status === 'waiting' &&
      frame >= debt.from &&
      debt.matchId === author.matchId &&
      debt.epoch === author.epoch &&
      debt.sid === author.sid &&
      debt.gen === author.gen
    )
      debt.receipts.add(frame);
  };
  const _readHostReconnectDebt = (debt, mod = _hostReconnectNative()) => {
    if (!_hostDebtIsCurrent(debt) || !_activeRoster?.has(debt.slot)) return 'stale';
    if (debt.status === 'unresolved') return 'unresolved';
    const fail = (reason) => {
      debt.status = 'unresolved';
      debt.request = null;
      _markHostMatchUnverified(debt, reason);
      _syncLog('RECONNECT-HOST-UNRESOLVED slot=' + debt.slot + ' reason=' + reason);
      return 'unresolved';
    };
    if (performance.now() >= debt.deadline) return fail('reconnect input proof expired');
    if (mod?._kn_get_failed_rollbacks?.() !== debt.failed) return fail('native rollback failed');
    debt.through = Math.max(debt.through, _frameNum - 1 - DELAY_FRAMES);
    while (debt.from <= debt.through && debt.receipts.delete(debt.from)) debt.from++;
    const edge = _frameNum - DELAY_FRAMES - KN_MAX_VISIBLE_ROLLBACK_DEPTH;
    if (debt.from <= debt.through && debt.from < edge) return fail('owed input left native history');
    if (
      (_syncQueueGen[debt.sid] || 0) !== debt.gen ||
      !_peers[debt.sid] ||
      _peers[debt.sid].slot !== debt.slot ||
      debt.from <= debt.through ||
      mod?._kn_get_frame?.() !== _frameNum ||
      mod?._kn_get_replay_depth?.() !== 0 ||
      mod?._kn_peek_pending_rollback?.() !== -1 ||
      _pendingCInputs.some((i) => i.frame <= debt.through)
    )
      return 'wait';
    return 'ready';
  };
  const _hostReconnectBlocksNativeCapture = (mod) => {
    if (_hostMatchUnverified()) return true;
    for (const [slot, debt] of _hostReconnectDebts) {
      if (!_hostDebtIsCurrent(debt)) {
        _hostReconnectDebts.delete(slot);
        continue;
      }
      if (!_activeRoster?.has(slot)) {
        _forgetHostReconnectDebt(debt);
        if (_hostMatchUnverified()) return true;
        continue;
      }
      const proven = debt.historyProven || debt.lastHandoffId;
      if (proven && performance.now() >= debt.deadline) {
        _hostReconnectDebts.delete(slot);
        continue;
      }
      if (!proven && _readHostReconnectDebt(debt, mod) !== 'ready') return true;
    }
    return false;
  };
  const _holdReconnectHostAnswer = (sid, id, via) => {
    const debt = _hostReconnectDebts.get(_peers[sid]?.slot);
    if (
      !debt ||
      debt.sid !== sid ||
      debt.gen !== (_syncQueueGen[sid] || 0) ||
      !_hostDebtIsCurrent(debt) ||
      !_activeRoster?.has(debt.slot)
    )
      return false;
    if (via.reconnectDebt === debt || (!via.protected && debt.lastHandoffId)) return false;
    if (via.protected && debt.status === 'waiting' && performance.now() < debt.deadline && id >= debt.lastHandoffId) {
      const previous = debt.request;
      if (!previous || id > previous.id) debt.request = { id, via };
    }
    return true;
  };
  const _receiveReconnectProofRequest = (sid, id, transport, channel = null) => {
    const peer = _peers[sid];
    if (
      _playerSlot !== 0 ||
      _phase !== PHASE_RUNNING ||
      !peer ||
      !_requestIdFrom(id) ||
      !_activeRoster?.has(peer.slot) ||
      _reconnectProofStatus(sid) !== true
    )
      return;
    // A phantom can retry only through an existing, current receipt debt.
    const route = _peerPhantom[peer.slot] ? null : _unsafeCheckpointRoutes.get(peer.slot);
    if (
      transport === 'dc' &&
      route?.key === sid &&
      channel === peer.dc &&
      _checkpointRouteCurrent(route) &&
      _checkpoint?.request(peer.slot, id)
    ) {
      _checkpointRoute = route;
      return;
    }
    _holdReconnectHostAnswer(sid, id, { protected: true, transport });
  };
  const _scheduleRecoveredHostGuest = (remoteSid, peer) => {
    // The host ran on predicted inputs for this guest while it was a
    // phantom, and its late real inputs landed past the rollback cap
    // or are settled below. Every other guest ran those frames on
    // something of its own: the guest's real inputs, heard all along,
    // or its own predictions. The host is authoritative: push its
    // state to every guest once it is final (the guest's real inputs
    // have caught up), or at the I1 deadline. The requests share their
    // frame and deadline, so they fall due together and one capture
    // goes to all of them (a broadcast): the `inputs-settled:` the
    // returning guest then sends is for a state every guest loads. A
    // sync the host schedules for its own reasons carries no request
    // number; another guest's own request already queued stays, to be
    // answered: any state the host takes from now on is for this frame
    // or a later one.
    const deadlineAt = performance.now() + SYNC_COORD_TIMEOUT_MS;
    _scheduledSyncRequests = _scheduledSyncRequests.filter((r) => r.targetSid !== remoteSid);
    const targets = [remoteSid, ..._syncTargetsFor(null).map((t) => t.sid)].filter(
      (sid, i, all) => all.indexOf(sid) === i && !_scheduledSyncRequests.some((r) => r.targetSid === sid),
    );
    for (const sid of targets) _scheduledSyncRequests.push({ targetFrame: _frameNum, targetSid: sid, deadlineAt });
    _armScheduledSyncClock();
    // That state will be for this frame or a later one, so the
    // guest's inputs from before this frame minus the delay are
    // settled by it already. (Only the host can say so here: a guest
    // may be taken back to an earlier frame and still need them.)
    _settleInputsBefore(peer.slot, _frameNum);
    _syncLog(
      `peer-recovery resync: host scheduled full sync for slot=${peer.slot} at f=${_frameNum} ` +
        `guests=${targets.map((sid) => _peers[sid]?.slot ?? '?').join(',')}`,
    );
  };
  let _stopHostReconnectClock = null;
  const _cancelHostReconnectClock = () => {
    const stop = _stopHostReconnectClock;
    _stopHostReconnectClock = null;
    stop?.();
  };
  const _armHostReconnectClock = () => {
    if (_stopHostReconnectClock) return;
    const epoch = _syncQueueEpoch;
    const stop = window.KNCore.startEvery(() => {
      if (_stopHostReconnectClock !== stop) return;
      if (
        epoch !== _syncQueueEpoch ||
        _phase !== PHASE_RUNNING ||
        _hostMatchUnverified() ||
        (!_hostReconnectDebts.size && !_deferredPhantomRecovery.size)
      ) {
        _cancelHostReconnectClock();
        return;
      }
      if (_checkpoint?.busy || (_config?.matchReturn && !_config.matchReturn.playing)) return;
      // A timer runs between native steps. The proof and capture gates
      // still check the current frame, authored inputs and pending replay.
      try {
        _serviceReconnectHostAnswers();
      } catch (error) {
        _syncLog(`reconnect proof wake failed: ${error}`);
      }
    }, 16);
    _stopHostReconnectClock = stop;
  };
  const _serviceReconnectHostAnswers = () => {
    if (_hostMatchUnverified()) return;
    if (_deferredPhantomRecovery.size && !_hostReconnectBlocksNativeCapture()) {
      for (const [sid, record] of _deferredPhantomRecovery) {
        _deferredPhantomRecovery.delete(sid);
        if (
          record.epoch === _syncQueueEpoch &&
          record.gen === (_syncQueueGen[sid] || 0) &&
          _peers[sid] === record.peer &&
          _activeRoster?.has(record.peer.slot)
        )
          _scheduleRecoveredHostGuest(sid, record.peer);
      }
    }
    for (const [slot, debt] of _hostReconnectDebts) {
      if (!_hostDebtIsCurrent(debt) || !_activeRoster?.has(slot)) {
        _forgetHostReconnectDebt(debt);
        if (_hostMatchUnverified()) return;
        continue;
      }
      if ((debt.historyProven || debt.lastHandoffId) && performance.now() >= debt.deadline) {
        _hostReconnectDebts.delete(slot);
        continue;
      }
      const state = _readHostReconnectDebt(debt);
      if (_hostMatchUnverified()) return;
      if (state === 'ready' && debt.request && !_hostReconnectBlocksNativeCapture()) {
        const pending = debt.request;
        if (pending.dispatching || performance.now() < (pending.nextDispatch || 0)) continue;
        if (pending.via.transport === 'socket' ? !socket?.connected : _peers[debt.sid]?.syncDc?.readyState !== 'open')
          continue;
        pending.dispatching = true;
        pending.nextDispatch = performance.now() + RB_INPUT_ASK_EVERY_MS;
        _answerDirectSyncRequest(debt.sid, pending.id, { ...pending.via, reconnectDebt: debt, pending });
      } else if (state === 'wait' && performance.now() >= debt.nextAsk) {
        const peer = _peers[debt.sid];
        if (peer?.dc?.readyState !== 'open' || (_syncQueueGen[debt.sid] || 0) !== debt.gen) continue;
        debt.nextAsk = performance.now() + RB_INPUT_ASK_EVERY_MS;
        let asks = 0;
        for (let f = debt.from; f <= debt.through && asks < RB_INPUT_ASK_MAX; ++f) {
          if (debt.receipts.has(f) || _pendingCInputs.some((p) => p.slot === debt.slot && p.frame === f)) continue;
          try {
            peer.dc.send('resend:' + f);
          } catch (_) {
            break;
          }
          ++asks;
        }
      }
    }
  };
  const _admitReconnectNativeCapture = (options, mod) => {
    const debt = options.reconnectDebt;
    if (_hostReconnectBlocksNativeCapture(mod)) return false;
    if (!debt) return true;
    if (
      debt.request !== options.pending ||
      _hostReconnectDebts.get(debt.slot) !== debt ||
      _readHostReconnectDebt(debt, mod) !== 'ready'
    )
      return false;
    // The returning slot's native receipt ledger does not prove what other
    // active owners contributed. Check the entire current roster at this
    // capture boundary, not when the asynchronous push was enqueued.
    const peers = getInputPeers();
    const inputs = new Set(peers.map((peer) => peer.slot));
    for (const slot of _activeRoster) {
      if (slot === _playerSlot) continue;
      if (!inputs.has(slot)) return false;
      // The returning owner's ledger above checks every consumed tag that
      // accrued after its kept-slot reset. Other slots have no such proof.
      if (slot !== debt.slot && (_peerPhantom[slot] || _corePhantomHistory.has(slot))) return false;
    }
    // Reset discarded the returning slot's JS input map. Its validated
    // native receipt ledger already proves those older inputs.
    return _liveStateConfirmed(
      mod,
      peers.filter((peer) => peer.slot !== debt.slot),
    );
  };

  const _requestIdFrom = (value) => (Number.isSafeInteger(value) && value > 0 ? value : 0);
  // `again`: the deadline asking again for an owed resync; any other request,
  // "now" or at a frame, marks the resync owed and starts its count afresh.
  const _beginResyncRequest = (at = -1, again = false) => {
    _resyncRequestInFlight = true;
    _resyncRequestSentAt = performance.now();
    _resyncRequestId++;
    _resyncRequestAt = at;
    _scheduleResyncDeadline(_resyncRequestId);
    if (!again) {
      _owedResync = true;
      _owedResyncAsksAgain = 0;
    }
    return _resyncRequestId;
  };
  // The number travels in a message of its own, just ahead of the request on
  // the same ordered channel: a host on an older version matches the request
  // strings exactly, and ignores a string it does not know.
  const _sendResyncRequest = (dc, requestId, request) => {
    if (_reconnectAnswerDebt && _reconnectAnswerScopeCurrent(_reconnectAnswerDebt.scope)) return false;
    dc.send(`sync-request-id:${requestId}`);
    dc.send(request);
    return true;
  };
  // The resync request rules are web/src/resync-request.ts (proved), reached
  // through window.KNCore.resyncRequest when a rule is used: kn-core.js loads
  // after this file. The models are specs/resync_flow.qnt,
  // specs/late_join_pause.qnt and specs/resync_reask.qnt.
  // Only its own answer ends a request (onlyItsAnswerEndsARequest).
  const _endsResyncRequest = (answerFor) =>
    window.KNCore.resyncRequest.endsRequest(answerFor, _resyncRequestId, _hostNumbersAnswers);
  const _answersAnOlderRequest = (answerFor) =>
    window.KNCore.resyncRequest.answersAnOlderRequest(answerFor, _resyncRequestId);
  // A state answering an older request, from before the frame this guest is
  // on or the frame the newest request named: applied, it would take this
  // guest back. Whether or not the newest request named a frame: after one
  // asked "now" (reconnect, network change, lifecycle, a missing delta base,
  // the late-join lost-host resync) a late answer was applied whatever its
  // frame (specs/resync_flow.qnt, immediateLateAnswerTest).
  const _isLateAnswerBehind = (state) =>
    !!state &&
    window.KNCore.resyncRequest.isLateAnswerBehind(
      state.answerFor || 0,
      state.frame,
      _resyncRequestId,
      _resyncRequestAt,
      _frameNum,
    );
  let _lastAppliedRecoveryId = 0;
  let _lastAppliedSyncHostFrame = -1; // host frame of the most recently applied sync state (discard stale explicit)
  let _pendingResyncState = null; // {bytes, frame} buffered for async apply at frame boundary
  // C-level sync: kn_sync_hash/read/write bypass retro_serialize for seamless resync
  let _hasKnSync = false;
  let _syncBufferOwner = null;
  let _syncBufPtr = 0;
  let _syncBufSize = 0;

  // Lazy-allocate the WASM sync buffer. Called before any kn_sync_read/write.
  // Deferred from startup because the 8MB malloc can trigger WASM memory growth
  // which detaches HEAPU8.buffer. Safe to call multiple times (no-op if already allocated).
  const ensureSyncBuffer = () => {
    const mod = window.EJS_emulator?.gameManager?.Module;
    if (mod !== _syncBufferOwner) _syncBufPtr = 0;
    if (_syncBufPtr) return;
    if (!mod?._malloc) return;
    _syncBufSize = 8 * 1024 * 1024 + 64 * 1024;
    _syncBufferOwner = mod;
    _syncBufPtr = mod._malloc(_syncBufSize);
    _syncLog(`sync buffer allocated: ptr=${_syncBufPtr} size=${_syncBufSize}`);
  };

  // The 18 words kn_pack_hidden_state_impl packs (AI FIFO, AI carry and
  // samples_format_changed, VI field, SI/DP flags, CP0 next interrupt and
  // cycle count, ...). Taken for every game: no game's code makes them safe
  // to leave behind when a state moves between pages.
  const _captureHiddenStateWords = (mod) => {
    if (!mod?._kn_pack_hidden_state_impl || !mod?._malloc || !mod?._free || !mod.HEAPU32) {
      return null;
    }
    const wordCount = 18;
    const ptr = mod._malloc(wordCount * 4);
    if (!ptr) return null;
    try {
      mod._kn_pack_hidden_state_impl(ptr);
      return Array.from(new Uint32Array(mod.HEAPU32.buffer, ptr, wordCount));
    } finally {
      mod._free(ptr);
    }
  };

  const _restoreHiddenStateWords = (mod, words, reason) => {
    const restoreFn = mod?._kn_restore_hidden_state_impl || mod?._kn_restore_hidden_state_boot;
    if (!words?.length || !restoreFn || !mod?._malloc || !mod?._free || !mod.HEAPU32) {
      return false;
    }
    // The native restore reads all 18 words: a shorter list would leave it
    // reading whatever follows in the heap.
    if (words.length < 18) {
      _syncLog(`${reason}: hidden state not restored: ${words.length} words, 18 needed`);
      return false;
    }
    const wordCount = 18;
    const ptr = mod._malloc(wordCount * 4);
    if (!ptr) return false;
    try {
      new Uint32Array(mod.HEAPU32.buffer, ptr, wordCount).set(words.slice(0, wordCount).map((w) => w >>> 0));
      restoreFn(ptr);
      const method = mod._kn_restore_hidden_state_impl ? 'full' : 'boot';
      _syncLog(`${reason}: restored hidden state (${method}) words=${wordCount}`);
      return true;
    } finally {
      mod._free(ptr);
    }
  };

  const _captureAudioFifoState = (mod) => {
    if (!_isSmashRemix() || !mod?._kn_get_audio_fifo_state || !mod?._malloc || !mod?._free || !mod.HEAPU32) {
      return null;
    }
    const ptr = mod._malloc(4 * 4);
    if (!ptr) return null;
    try {
      mod._kn_get_audio_fifo_state(ptr);
      return Array.from(new Uint32Array(mod.HEAPU32.buffer, ptr, 4));
    } finally {
      mod._free(ptr);
    }
  };

  const _restoreAudioFifoState = (mod, words, reason) => {
    if (!words?.length || !mod?._kn_set_audio_fifo_state) return false;
    const vals = words.slice(0, 4).map((w) => w >>> 0);
    if (vals.length < 4) return false;
    mod._kn_set_audio_fifo_state(vals[0], vals[1], vals[2], vals[3]);
    _syncLog(`${reason}: restored audio FIFO [${vals.join(',')}]`);
    return true;
  };

  // The RSP HLE plugin's state (kn_hle_save_to: g_hle from alist_buffer up to
  // cached_ucodes), which kn_sync_read does not carry. The rollback ring
  // saves it per frame; a resync must carry it too.
  const _captureHleState = (mod) => {
    if (!mod?._kn_hle_state_size || !mod?._kn_hle_save_to || !mod?._malloc || !mod?._free || !mod.HEAPU8) {
      return null;
    }
    const size = mod._kn_hle_state_size();
    if (!(size > 0)) return null;
    const ptr = mod._malloc(size);
    if (!ptr) return null;
    try {
      mod._kn_hle_save_to(ptr);
      return new Uint8Array(mod.HEAPU8.buffer, ptr, size).slice();
    } finally {
      mod._free(ptr);
    }
  };

  const _restoreHleState = (mod, bytes, reason) => {
    if (!bytes?.length || !mod?._kn_hle_restore_from || !mod?._malloc || !mod?._free || !mod.HEAPU8) return false;
    const size = mod._kn_hle_state_size?.() ?? -1;
    if (size !== bytes.length) {
      // Another core build lays g_hle out differently: its bytes are not ours.
      _syncLog(`${reason}: HLE state not restored: ${bytes.length} bytes, this core's is ${size}`);
      return false;
    }
    const ptr = mod._malloc(size);
    if (!ptr) return false;
    try {
      mod.HEAPU8.set(bytes, ptr);
      mod._kn_hle_restore_from(ptr);
      return true;
    } finally {
      mod._free(ptr);
    }
  };

  // What a resync carries beside kn_sync_read's bytes, taken at the same
  // instant: the hidden words and the HLE state. Without them a guest keeps
  // its own after the load (measured: HLE bytes and ai.samples_format_changed
  // differed from the host's after every resync). Null fields when the core
  // has no export for them; an older host sends neither.
  const _captureResyncExtras = (mod) => {
    return { hiddenWords: _captureHiddenStateWords(mod), hle: _captureHleState(mod) };
  };

  // On the wire. The DataChannel string, sent just ahead of the state's
  // header on the same channel: sync-extras:<word>,<word>,...:<HLE base64>.
  // Its own message, so a guest that does not know it drops it and still
  // reads the header (peer-protocol.ts).
  const _resyncExtrasText = (extras) => {
    if (!extras?.hiddenWords?.length && !extras?.hle?.length) return null;
    const words = (extras.hiddenWords || []).map((w) => w >>> 0).join(',');
    return `sync-extras:${words}:${extras.hle?.length ? uint8ToBase64(extras.hle) : ''}`;
  };

  // HLE bytes that do not decode are dropped, as if none were sent.
  const _hleFromBase64 = (b64) => {
    if (typeof b64 !== 'string' || !b64) return null;
    try {
      return base64ToUint8(b64);
    } catch (_) {
      _syncLog('resync extras: HLE state is not base64, dropped');
      return null;
    }
  };

  const _resyncExtrasFromText = (text) => {
    const [, words, hle] = text.split(':');
    return {
      hiddenWords: words ? words.split(',').map((w) => Number(w) >>> 0) : null,
      hle: _hleFromBase64(hle),
    };
  };

  // The socket message's fields: absent when there is nothing to carry.
  const _resyncExtrasFields = (extras) => {
    return {
      ...(extras?.hiddenWords?.length ? { hiddenWords: extras.hiddenWords.map((w) => w >>> 0) } : {}),
      ...(extras?.hle?.length ? { hle: uint8ToBase64(extras.hle) } : {}),
    };
  };

  const _resyncExtrasFromFields = (msg) => {
    return {
      hiddenWords: Array.isArray(msg.hiddenWords) ? msg.hiddenWords.map((w) => Number(w) >>> 0) : null,
      hle: _hleFromBase64(msg.hle),
    };
  };

  // Applied straight after kn_sync_write, before the next frame runs: the
  // hidden words last, so they hold over what the load set (the core's
  // kn_sync_write sets ai.samples_format_changed to 1, word 13).
  const _applyResyncExtras = (mod, extras, reason) => {
    if (!extras) return;
    const hle = _restoreHleState(mod, extras.hle, reason);
    const words = _restoreHiddenStateWords(mod, extras.hiddenWords, reason);
    _syncLog(
      `${reason}: resync extras applied hle=${hle ? extras.hle.length : 0} words=${words ? extras.hiddenWords.length : 0}`,
    );
  };

  // Cartridge save memory (EEPROM/SRAM/flash/mempak). Neither kn_sync nor
  // retro_serialize carries it, so without this sidecar every peer keeps the
  // save file from its own browser under the host's RDRAM. Smash Remix reads
  // settings back from save memory in the menus: room 5AB4NK8U (2026-09-27)
  // went through the same stage-select inputs on both peers and landed on
  // Peach's Castle for the host and Flat Zone for the guest.
  const _saveRamRegion = (mod) => {
    if (!mod?._get_memory_data || !mod.stringToNewUTF8 || !mod.HEAPU8) return null;
    const key = mod.stringToNewUTF8('RETRO_MEMORY_SAVE_RAM');
    const res = mod._get_memory_data(key);
    mod._free(key);
    if (!res) return null;
    const [size, ptr] = mod.UTF8ToString(res).split('|').map(Number);
    return size > 0 && ptr > 0 ? { size, ptr } : null;
  };
  const _captureSaveRam = (mod) => {
    try {
      const region = _saveRamRegion(mod);
      return region ? mod.HEAPU8.slice(region.ptr, region.ptr + region.size) : null;
    } catch (_) {
      return null;
    }
  };
  const _writeSaveRam = (mod, bytes, reason, protectLocal = true) => {
    if (!bytes?.length) return false;
    try {
      const region = _saveRamRegion(mod);
      if (!region) {
        _syncLog(`${reason}: save RAM not writable (no RETRO_MEMORY_SAVE_RAM)`);
        return false;
      }
      if (protectLocal) _protectLocalSaveFile(mod);
      mod.HEAPU8.set(bytes.subarray(0, Math.min(bytes.length, region.size)), region.ptr);
      return true;
    } catch (e) {
      _syncLog(`${reason}: save RAM write failed: ${e?.message || e}`);
      return false;
    }
  };
  // Once a guest runs on the host's save memory, EmulatorJS would flush it
  // into this browser's save file (every 5 min by default, and on exit) and
  // overwrite the player's own progress and settings. Keep it in memory only
  // for the match; stop() puts the player's own save back. Kept on the
  // gameManager, which outlives the engine (the emulator hibernates between
  // games).
  const _protectLocalSaveFile = (mod) => {
    const ejs = window.EJS_emulator;
    const gm = ejs?.gameManager;
    if (!gm || gm._knOwnSaveRam) return;
    gm._knOwnSaveRam = _captureSaveRam(mod) || new Uint8Array(0);
    gm._knSaveInterval = ejs.saveSaveInterval ? ejs.getSettingValue?.('save-save-interval') || '300' : null;
    gm.saveSaveFiles = () => {};
    if (ejs.saveSaveInterval) {
      clearInterval(ejs.saveSaveInterval);
      ejs.saveSaveInterval = null;
    }
    _syncLog("local save file protected: host's save RAM stays in memory");
  };
  const _restoreLocalSaveFile = () => {
    const ejs = window.EJS_emulator;
    const gm = ejs?.gameManager;
    if (!gm?._knOwnSaveRam) return;
    const own = gm._knOwnSaveRam;
    const interval = gm._knSaveInterval;
    gm._knOwnSaveRam = null;
    gm._knSaveInterval = null;
    try {
      const mod = gm.Module;
      const region = own.length ? _saveRamRegion(mod) : null;
      if (region) mod.HEAPU8.set(own.subarray(0, Math.min(own.length, region.size)), region.ptr);
      delete gm.saveSaveFiles; // back to the EmulatorJS method
      if (interval) ejs.menuOptionChanged?.('save-save-interval', interval);
      _syncLog(`local save file restored (${own.length} bytes)`);
    } catch (e) {
      _syncLog(`local save file restore failed: ${e?.message || e}`);
    }
  };
  // The initial state goes to players only: spectators never load it
  // (handleSaveStateMsg), and it carries the host's save RAM. The server fans
  // it out (toPlayers), so the host uploads it once whatever the player count.
  const _emitSaveStateToPlayers = (msg) => {
    // Cached boot sends can await compression after their startup check.
    if (typeof _recovery !== 'undefined' && _recovery.publication?.holding()) return;
    socket.emit('data-message', { ...msg, toPlayers: true });
  };
  // The sidecar is gzipped: RETRO_MEMORY_SAVE_RAM is every save type at once
  // (~290KB, mostly zeros), and the late-join message already carries a
  // ~3.5MB state against the server's 4MB relay limit.
  const _encodeSaveRam = async (mod) => {
    const bytes = _captureSaveRam(mod);
    if (!bytes) return null;
    try {
      return (await compressAndEncode(bytes)).data;
    } catch (e) {
      if (e?.name === 'AbortError') throw e;
      _syncLog(`save RAM encode failed: ${e?.message || e}`);
      return null;
    }
  };
  const _decodeSaveRam = async (msg) => {
    try {
      if (msg?.saveRam) return await decodeAndDecompress(msg.saveRam);
      if (msg?.saveData) return base64ToUint8(msg.saveData); // pre-gzip late-join senders
    } catch (e) {
      if (e?.name === 'AbortError') throw e;
      _syncLog(`save RAM decode failed: ${e?.message || e}`);
    }
    return null;
  };

  // 2026-04-29 audio-diag helpers. Capture cp0+AI state plus the
  // AI-controller invariant probe (BUSY ⇒ AI_INT scheduled) at restore
  // stages and around kn_normalize_event_queue. Includes the signed-rel
  // snapshot of AI_INT pre/post normalize. Removed once the silent-audio
  // root cause is fixed.
  const _AUDIO_DUMP_WORDS = 96;
  const _dumpAudioStateRaw = (mod) => {
    if (!mod?._kn_dump_audio_state || !mod?._malloc || !mod?._free || !mod.HEAPU32) {
      return null;
    }
    const ptr = mod._malloc(_AUDIO_DUMP_WORDS * 4);
    if (!ptr) return null;
    try {
      mod._kn_dump_audio_state(ptr, _AUDIO_DUMP_WORDS);
      return Array.from(new Uint32Array(mod.HEAPU32.buffer, ptr, _AUDIO_DUMP_WORDS));
    } finally {
      mod._free(ptr);
    }
  };
  const _formatAudioDump = (raw, label) => {
    if (!raw) return `${label}: <no kn_dump_audio_state export>`;
    const u = (n) => raw[n] >>> 0;
    const s = (n) => raw[n] | 0;
    const hex = (n) => '0x' + (raw[n] >>> 0).toString(16);
    const evtCount = u(56);
    const events = [];
    for (let k = 0; k < evtCount; k++) {
      const base = 57 + k * 2;
      if (base + 1 >= raw.length) break;
      const type = u(base);
      const relU = u(base + 1);
      const relS = relU | 0;
      events.push(`t${type}:${relU}u/${relS}s`);
    }
    const aiBusy = (u(0) & 0x40000000) !== 0;
    const aiHasInt = events.some((e) => e.startsWith('t64:'));
    const invariantOk = !aiBusy || aiHasInt;
    return (
      `AUDIO-DUMP ${label} ` +
      `aiStatus=${hex(0)} aiLen=${u(1)} aiDram=${hex(2)} dacrate=${u(3)} ` +
      `f0=[a:${hex(4)} l:${u(5)} d:${u(6)}] f1=[a:${hex(7)} l:${u(8)} d:${u(9)}] ` +
      `lastRead=${u(10)} delayedCarry=${u(11)} fmtChanged=${u(12)} ` +
      `count=${hex(13)} nextInt=${hex(14)} cycCount=${s(15)}s/${u(15)}u compare=${hex(16)} ` +
      `det=${u(17)} skip=${u(18)} smpCount=${u(19)} smpRate=${u(20)} ` +
      `lastFreq=${u(21)} lastSkipReason=${hex(22)} ` +
      `cnt[dma=${u(23)} eod=${u(24)} ailen=${u(25)} cap=${u(26)} skp=${u(27)}] ` +
      `probe[norm=${u(28)} allocFail=${u(29)} preN=${u(30)} postN=${u(31)} postStep=${u(32)} postKnSync=${u(33)} postClean=${u(34)}] ` +
      `aiRel[preS=${s(35)} postS=${s(36)} preCnt=${hex(37)} postCnt=${hex(38)}] ` +
      `firstViol[loc=${u(39)} status=${hex(40)} count=${hex(41)} dma=${u(42)} eod=${u(43)}] ` +
      `vi[vsync=${u(44)} vintr=${u(45)} status=${hex(46)} delay=${u(47)} cps=${u(48)} field=${u(49)} noEvt=${u(50)} preCnt=${u(51)} postCnt=${u(52)} rel1=${s(53)} rel2=${s(54)}] ` +
      `INVARIANT=${invariantOk ? 'ok' : 'VIOLATED'} ` +
      `q[${events.join(',')}]`
    );
  };
  const _logAudioDump = (mod, label) => {
    const raw = _dumpAudioStateRaw(mod);
    if (raw) _syncLog(_formatAudioDump(raw, label));
  };
  // Expose so kn-audio.js can request a dump from outside this module.
  window._knDumpAudioState = (label) => {
    const mod = window.EJS_emulator?.gameManager?.Module;
    if (mod) _logAudioDump(mod, label);
  };
  // Cheap per-call invariant check; returns 1 if the AI invariant is
  // violated AT THIS MOMENT (BUSY without AI_INT). Counters in C track
  // total + per-location.
  const _checkAiInvariant = (mod, locationId) => {
    if (!mod?._kn_diag_check_invariant) return 0;
    return mod._kn_diag_check_invariant(locationId) | 0;
  };

  // Generic post-state-load cleanup — runs the C-side kn_post_state_load_cleanup
  // (event-queue normalize + AI_INT-when-BUSY synthesizer + JIT invalidate) for
  // any game that loads state at the lockstep start boundary. Originally gated
  // to Remix because it was added for Remix's kn-sync path, but the underlying
  // AI controller stuck-state (BUSY=1 with no AI_INT in cp0 queue, captured
  // when the host snapshots between AI_INT firing and the next DMA scheduling
  // its successor) reproduces just as well via libretro savestate on SSB64 —
  // room SS9QA5C3 (2026-04-29) had silent audio on host because the synthesizer
  // never ran. C function is named without Remix in build/build.sh; matched here.
  const _postStateLoadCleanup = (mod, reason) => {
    if (mod?._kn_post_state_load_cleanup) {
      mod._kn_post_state_load_cleanup();
      _syncLog(`${reason}: post-state cleanup applied`);
      return true;
    }
    if (mod?._kn_normalize_event_queue) {
      mod._kn_normalize_event_queue();
      _syncLog(`${reason}: normalized event queue after state load`);
      return true;
    }
    return false;
  };

  const _captureInitialStateBytes = (gm) => {
    const mod = gm?.Module;
    if (REMIX_INITIAL_SYNC_USE_KN_SYNC && _isSmashRemix() && mod?._kn_sync_read && mod?._kn_sync_write && mod?.HEAPU8) {
      ensureSyncBuffer();
      if (_syncBufPtr && _syncBufSize > 0) {
        // 2026-04-29 audio-diag: capture host AI state before payload read.
        _logAudioDump(mod, 'host:before-kn-sync-read');
        const t0 = performance.now();
        const bytesWritten = mod._kn_sync_read(_syncBufPtr, _syncBufSize);
        const t1 = performance.now();
        if (bytesWritten > 0) {
          const bytes = new Uint8Array(mod.HEAPU8.buffer, _syncBufPtr, bytesWritten).slice();
          _syncLog(
            `Smash Remix initial sync: kn_sync_read ${Math.round(bytes.length / 1024)}KB in ${(t1 - t0).toFixed(1)}ms`,
          );
          return {
            bytes,
            kind: 'kn-sync',
            hle: _captureHleState(mod),
            hiddenWords: _captureHiddenStateWords(mod),
            audioFifo: _captureAudioFifoState(mod),
          };
        }
        _syncLog('Smash Remix initial sync: kn_sync_read returned 0, falling back to savestate');
      }
    }

    const raw = gm.getState();
    const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
    return {
      bytes,
      kind: 'savestate',
      hiddenWords: _captureHiddenStateWords(mod),
      audioFifo: _captureAudioFifoState(mod),
    };
  };

  let _awaitingResyncAt = 0; // timestamp when pause started (safety timeout)
  let _syncTargetFrame = -1; // guest: hold incoming state until this frame, then apply (or stall)
  let _syncTargetDeadlineAt = 0; // I1 (MF3): wall-clock deadline for _syncTargetFrame
  const SYNC_COORD_TIMEOUT_MS = 3000;
  let _cancelSyncTargetClock = null;
  const _clearSyncTarget = () => {
    _syncTargetFrame = -1;
    _syncTargetDeadlineAt = 0;
    const cancel = _cancelSyncTargetClock;
    _cancelSyncTargetClock = null;
    cancel?.();
  };
  const _armSyncTarget = (frame) => {
    _clearSyncTarget();
    const epoch = _syncQueueEpoch;
    _syncTargetFrame = frame;
    _syncTargetDeadlineAt = performance.now() + SYNC_COORD_TIMEOUT_MS;
    const cancel = window.KNCore.startAfter(() => {
      if (_cancelSyncTargetClock !== cancel || _syncQueueEpoch !== epoch) return;
      _cancelSyncTargetClock = null;
      const elapsed = Math.round(performance.now() - (_syncTargetDeadlineAt - SYNC_COORD_TIMEOUT_MS));
      _syncLog(
        `COORD-SYNC-TIMEOUT target=${_syncTargetFrame} f=${_frameNum} ` +
          `elapsed=${elapsed}ms pendingState=${!!_pendingResyncState} — dropping target`,
      );
      // MF3: release the hold even when the frame clock is stopped. The
      // next eligible frame boundary still owns native installation.
      _clearSyncTarget();
      if (_runSubstate === RUN_AWAITING_RESYNC) _runSubstate = RUN_NORMAL;
    }, SYNC_COORD_TIMEOUT_MS);
    _cancelSyncTargetClock = cancel;
  };
  // A resync state at most this many frames ahead of the guest is held until the
  // guest reaches its frame instead of applying at once (see tick()). Larger
  // gaps (boot sync) realign the guest's frame counter in applySyncState.
  const SYNC_HOLD_MAX_FRAMES = 2;
  let _scheduledSyncRequests = []; // host: [{targetFrame, targetSid, requestId}] pending coord captures
  // host: in-flight state pushes don't requeue after the queue was cleared,
  // per sid (resetPeerState) or for the whole match (stop).
  const _syncQueueGen = {};
  let _syncQueueEpoch = 0;
  // host: per guest sid, the state transfers handed to its channel, one at a
  // time (sendSyncChunks). Per-peer state: resetPeerState drops it.
  let _syncSendChains = {};

  // Proactive state push: host sends delta state every N frames so guests have a
  // fresh snapshot ready for instant resyncs — no request-response RTT needed.
  let _syncIsProactive = false; // true when current incoming sync-start is a proactive push

  // Apply buffered proactive state immediately on desync, skipping the round-trip.
  // Returns true if a preloaded state was promoted (caller should NOT send sync-request).

  // Frame pacing (GGPO-style frame advantage cap)
  const FRAME_ADV_ALPHA_UP = 0.1; // EMA when advantage is rising (slow to trigger)
  const FRAME_ADV_ALPHA_DOWN = 0.2; // EMA when advantage is falling (fast to release)
  const FRAME_PACING_WARMUP = 120; // skip pacing during first 120 frames (~2s boot)
  let _frameAdvantage = 0; // smoothed frame advantage (EMA)
  let _frameAdvRaw = 0; // instantaneous frame advantage (for logging)
  let _pacingThrottleStartAt = 0; // wall-clock when continuous throttle began (I1 deadline)
  const PACING_THROTTLE_TIMEOUT_MS = 5000; // I1: max continuous pacing stall before forced release
  // Pacing summary stats (reset every 300 frames)
  let _pacingCapsCount = 0;
  let _pacingCapsFrames = 0;
  let _pacingMaxAdv = 0;
  let _pacingAdvSum = 0;
  let _pacingAdvCount = 0;
  // Pacing skip counter — used by the tighter proportional throttle
  // (Fix 3): excess=1 → 50% skip, excess≥2 → 100% stall. The old
  // 3-stage SKIP_TABLE was removed in favor of this tighter policy.
  const PACING_LOG_INTERVAL_MS = 1000;
  let _pacingLastLogAt = 0;
  let _pacingSuppressedLogs = 0;
  const _logPacing = (msg, force = false) => {
    const now = performance.now();
    if (!force && now - _pacingLastLogAt < PACING_LOG_INTERVAL_MS) {
      _pacingSuppressedLogs++;
      return;
    }
    const suffix = _pacingSuppressedLogs > 0 ? ` suppressed=${_pacingSuppressedLogs}` : '';
    _pacingSuppressedLogs = 0;
    _pacingLastLogAt = now;
    _syncLog(`${msg}${suffix}`);
  };
  // Periodic pacing summary (~5s): averages/caps over the preceding 300 frames, then resets the window.
  const _logPacingSummary = () => {
    if (_pacingAdvCount <= 0) return;
    const avgAdv = (_pacingAdvSum / _pacingAdvCount).toFixed(1);
    _syncLog(
      `PACING f=${_frameNum} avgAdv=${avgAdv} maxAdv=${_pacingMaxAdv.toFixed(1)} capsCount=${_pacingCapsCount} capsFrames=${_pacingCapsFrames}`,
    );
    _pacingCapsCount = 0;
    _pacingCapsFrames = 0;
    _pacingMaxAdv = 0;
    _pacingAdvSum = 0;
    _pacingAdvCount = 0;
  };

  let _inDeterministicStep = false; // gate for performance.now() override during frame step
  let _deterministicPerfNow = null; // saved override function
  let _visChangeHandler = null; // stored for removal in stopSync()
  let _networkChangeHandler = null; // stored for removal in stopSync()
  let _unloadVisChangeHandler = null; // pagehide-equivalent for mobile Safari; removed in stop()
  let _focusHandler = null; // stored for removal in stopSync()
  let _blurHandler = null; // stored for removal in stopSync()
  let _focusRestoreHandler = null; // pointer/touch recovery when browser chrome stole focus
  let _controlsFocusLost = false;
  let _warmReturnMatch = null;
  let _warmAudioExpiry = null;
  let _bootGestureAbort = null; // AbortController for the gesture-prompt listeners; aborted in stop()
  // Restore handle for the AudioContext hijack installed in the gesture handler.
  // If EJS never calls `new AudioContext()` during a match (hibernate/wake reuse),
  // the hijack is never consumed and would leak across matches — a subsequent
  // `new AC({sampleRate: 44100})` call from play.js would hit the stale hijack,
  // ignore its arguments, and return the previous match's _ejsCtx at the device's
  // native rate (48000 on iPhone), causing an audible pitch shift.
  let _acHijackRestore = null;
  let _pageShowHandler = null; // stored for removal in stopSync()
  let _pageHideHandler = null; // stored for removal in stopSync()
  let _syncWorkerUrl = null; // Blob URL for sync worker (revoke on stop)

  // Spectator streaming state
  let _hostStream = null; // MediaStream for spectator canvas streaming
  let _spectatorCanvasWait = null;
  let _guestVideo = null; // <video> element (spectator only)

  // Expose for Playwright
  window._playerSlot = _playerSlot;
  window._isSpectator = _isSpectator;
  KNState.peers = _peers;
  KNState.frameNum = 0;

  // -- Audio pipeline (delegated to kn-audio.js) --
  async function initAudioPlayback() {
    const session = _sessionId;
    const playback = _audio.init({
      log: _syncLog,
      getFrame: () => _frameNum,
      getSlot: () => _playerSlot,
      getLastRbFrame: () => _lastRollbackDoneFrame,
      getResetAudioCalls: () => _resetAudioCallsSinceRb,
      knEvent: KNEvent,
    });
    // Show video to already-open viewers even if playback is still loading.
    startSpectatorStream();
    await playback;
    if (_sessionId === session) startSpectatorStream();
  }
  const feedAudio = () => _audio.feed();

  const setStatus = (msg, recovery) => {
    _syncLog(msg);
    if (!_coreFatalError && _config?.onStatus) _config.onStatus(msg, recovery);
  };

  // Reset pacing state after late-join pause. Wall clock time advances
  // during the pause but the tick loop is frozen — without this reset,
  // the phantom detector sees the pause duration as "peer went silent"
  // and permanently excludes the late joiner from pacing, allowing the
  // host to run unchecked ahead.
  const _resetPacingAfterLateJoin = () => {
    // The pause itself cannot count toward a pacing or rollback stall.
    if (_runSubstate === RUN_PACING || _runSubstate === RUN_RB_STALL) _runSubstate = RUN_NORMAL;
    _pacingThrottleStartAt = 0;
    _rollbackStallStart = 0;
    const now = performance.now();
    for (const slot of Object.keys(_peerLastAdvanceTime)) {
      _peerLastAdvanceTime[slot] = now;
    }
    for (const slot of Object.keys(_peerPhantom)) {
      if (_peerPhantom[slot]) {
        _syncLog(`late-join resume: clearing phantom for slot ${slot}`);
        _peerPhantom[slot] = false;
      }
    }
  };

  const _lateJoinHoldsFrame = () => _lateJoinPausedAt !== null || _stopLateJoinGuestPause !== null;
  const _clearLateJoinGuestPause = () => {
    const stop = _stopLateJoinGuestPause;
    _stopLateJoinGuestPause = null;
    stop?.();
    return !!stop;
  };
  const _holdGuestFramesForLateJoin = () => {
    _clearLateJoinGuestPause();
    const pausedAt = performance.now();
    const stop = window.KNCore.startAfter(() => {
      if (_stopLateJoinGuestPause !== stop) return;
      _stopLateJoinGuestPause = null;
      _syncLog(
        `LATE-JOIN-GUEST-PAUSE-TIMEOUT f=${_frameNum} pausedMs=${Math.round(performance.now() - pausedAt)} — ` +
          'no resume from the host, resuming',
      );
      _resetPacingAfterLateJoin();
    }, LATE_JOIN_GUEST_PAUSE_TIMEOUT_MS);
    _stopLateJoinGuestPause = stop;
  };

  const clearLateJoinReadyRetry = () => {
    if (_lateJoinReadyRetryTimer) {
      clearInterval(_lateJoinReadyRetryTimer);
      _lateJoinReadyRetryTimer = null;
    }
  };

  function _peerEntryForSlot(slot) {
    for (const entry of Object.entries(_peers)) {
      if (entry[1]?.slot === slot) return entry;
    }
    return null;
  }

  function _beginLifecycleResyncGuard(reason) {
    const wasPending = _lifecycleResyncPending;
    _lifecycleResyncPending = true;
    _lifecycleResyncStartedAt = performance.now();
    _resumeInputGuardUntil = Math.max(
      _resumeInputGuardUntil,
      _lifecycleResyncStartedAt + LIFECYCLE_RESYNC_INPUT_GUARD_MS,
    );
    if (!wasPending) _syncLog(`${reason}: lifecycle resync guard armed`);
  }

  function _clearLifecycleResyncGuard(reason) {
    if (!_lifecycleResyncPending) return;
    _lifecycleResyncPending = false;
    _lifecycleResyncStartedAt = 0;
    _syncLog(`${reason}: lifecycle resync guard cleared`);
  }

  function _requestSocketFullResync(reason, again = false) {
    if (_reconnectAnswerDebt && _reconnectAnswerScopeCurrent(_reconnectAnswerDebt.scope)) return false;
    if (_playerSlot === 0 || _phase !== PHASE_RUNNING || !socket) return false;
    const hostEntry = _peerEntryForSlot(0);
    const hostSid = hostEntry?.[0];
    if (!hostSid) {
      _syncLog(`${reason}: socket sync-request-full skipped — no host peer`);
      return false;
    }
    try {
      _beginLifecycleResyncGuard(reason);
      const requestId = _beginResyncRequest(-1, again);
      _clearSyncTarget();
      _signalSocket.emit('data-message', {
        type: 'sync-request-full-socket',
        targetSid: hostSid,
        requesterSid: socket.id,
        reason,
        frame: _frameNum,
        requestId,
      });
      _syncLog(`${reason}: sent socket sync-request-full to host`);
      return true;
    } catch (err) {
      _resyncRequestInFlight = false;
      _syncLog(`${reason}: socket sync-request-full failed: ${err?.message || err}`);
      return false;
    }
  }

  const onDataMessage = (msg) => {
    if (!msg?.type) return;
    if (msg.type === window.KNCore.checkpoint.CHECKPOINT_MESSAGE) {
      _checkpoint?.receive(msg);
      return;
    }
    if (msg.type === 'recovery-input-proof-request' || msg.type === 'recovery-input-proof-reply') {
      if (window.KNCore?.recovery?.createOwnerProofRelay) _readOwnerPacket(msg);
      return;
    }
    // Any member of the room, spectators included, can write to the server's
    // relay, so nothing a message says about itself is believed. The server
    // stamps the true sender (KNCore.checkRelayed, web/src/relay.ts): a
    // message that installs emulator state is taken only from slot 0, a
    // request for state only from a player, and it is answered to the socket
    // that really sent it, not the one it names. A message with no stamp, or
    // one this page cannot check (the bundle did not load), is refused.
    const protectedRequest = msg.type === RECONNECT_PROOF_REQUEST + '-socket';
    const authMessage = protectedRequest ? { ...msg, type: 'sync-request-full-socket' } : msg;
    const from = window.KNCore?.checkRelayed?.(authMessage) ?? null;
    if (!from?.allowed) {
      _syncLog(`relayed ${msg.type} refused: sender ${from?.sid ?? 'unknown'} slot=${from?.slot ?? null}`);
      return;
    }
    msg = { ...msg, requesterSid: from.sid, senderSid: from.sid };
    if (protectedRequest) {
      const key = _peerKey(from.sid);
      if (key && _currentSid(key) === from.sid && msg.matchId === KNState.matchId)
        _receiveReconnectProofRequest(key, msg.requestId, 'socket');
      return;
    }
    if (msg.type === 'save-state') handleSaveStateMsg(msg);
    if (msg.type === 'late-join-state') handleLateJoinState(msg);
    if (msg.type === 'request-late-join') handleLateJoinRequest(msg);
    if (msg.type === 'sync-request-full-socket') handleSocketSyncRequest(msg);
    if (msg.type === 'sync-state-socket') handleSocketSyncState(msg);
    if (msg.type === 'late-join-ready') {
      finishLateJoinReady('Socket.IO', _peerKey(msg.senderSid) || null);
    }
  };

  const handleSocketSyncRequest = (msg) => {
    if (_playerSlot !== 0 || _phase !== PHASE_RUNNING) return;
    const requesterSid = _peerKey(typeof msg.requesterSid === 'string' ? msg.requesterSid : '');
    if (!requesterSid || !_peers[requesterSid]) {
      _syncLog(`socket sync-request-full ignored — unknown requester ${requesterSid || 'null'}`);
      return;
    }
    _syncLog(`received socket sync-request-full from ${requesterSid} reason=${msg.reason || 'unknown'}`);
    // Watched and followed up like a data-channel request, over the socket
    // (specs/sync_follow_up.qnt, SOCKET_WATCHED).
    _answerDirectSyncRequest(requesterSid, _requestIdFrom(msg.requestId), {
      transport: 'socket',
      reason: msg.reason || 'socket-request',
    });
  };

  const handleSocketSyncState = async (msg) => {
    if (_playerSlot === 0 || _isSpectator || _phase !== PHASE_RUNNING) return;
    if (msg.targetSid && !_isOwnSid(msg.targetSid)) return;
    const sourceKey = _peerKey(msg.senderSid);
    const answerScope = _reconnectAnswerScope(sourceKey);
    const inputEpoch = _syncQueueEpoch;
    const frame = Number.parseInt(msg.frame, 10);
    if (!Number.isFinite(frame)) {
      _syncLog('socket sync-state ignored — invalid frame');
      return;
    }
    try {
      _syncLog(
        `socket sync-state received: frame=${frame} full=${msg.full ? 'true' : 'false'} ` +
          `wire=${Math.round((msg.compressedSize || msg.data?.length || 0) / 1024)}KB reason=${msg.reason || 'unknown'}`,
      );
      const answerFor = _requestIdFrom(msg.requestId);
      if (answerFor > 0) _hostNumbersAnswers = true;
      await _decodingSyncAnswer(async () => {
        const decompressed = await decodeAndDecompress(msg.data);
        if (inputEpoch !== _syncQueueEpoch || (answerScope && !_reconnectAnswerScopeCurrent(answerScope))) return;
        await _handleDecodedSyncPayload({
          decompressed,
          frame,
          isFull: !!msg.full,
          isProactive: !!msg.proactive,
          wireSize: msg.compressedSize || 0,
          source: 'socket',
          answerFor,
          answerScope,
          proofFor: msg.reconnectMatch === KNState.matchId ? _requestIdFrom(msg.reconnectProofFor) : 0,
          extras: _resyncExtrasFromFields(msg),
        });
      });
    } catch (err) {
      _syncLog(`socket sync-state failed: ${err?.message || err}`);
    }
  };

  // Per-requester cooldown for late-join state captures. Each capture pauses
  // the host, runs gm.getState() + gzip + base64 encoding (1.5MB+ blob), and
  // momentarily tanks throughput. A malicious peer join/leave-looping could
  // pin the main thread without this guard. 8s is well over the legitimate
  // resync interval; a real reconnect after disconnect already starts fresh.
  const _LATE_JOIN_COOLDOWN_MS = 8000;
  const _lateJoinLastSentAt = new Map(); // requesterSid -> ms timestamp
  const _lateJoinOfferedDelay = new Map(); // requesterSid -> the joiner's requested delay, 0 if none

  // The joiner's wait for an answer to its state request, as an Effect
  // program (web/src/late-join-wait.ts): repeated request, deadline, and a
  // race between "here is the state" and "join the start". null when the
  // bundle did not load; the request is then sent once, as it used to be.
  const LATE_JOIN_WAIT_RETRY_MS = 5000;
  const LATE_JOIN_WAIT_TIMEOUT_MS = 60000;
  let _lateJoinWait = null;

  const _sendLateJoinRequest = () => {
    // A match the host ran alone at 0 moves to the larger delay requested
    // by the host and its first joiner (delayAtJoin).
    const hostPeer = Object.values(_peers).find((p) => p?.slot === 0);
    const samples = hostPeer?.rttSamples?.length ? hostPeer.rttSamples : hostPeer?._rttSamples;
    const delay = window.getFixedDelayPreference?.() ?? _delayFromRttSamples(samples, _delayIsLockstep());
    socket.emit('data-message', {
      type: 'request-late-join',
      requesterSid: socket.id,
      caps: { [window.KNCore.controllerMask.MASK_CAP]: true },
      ...(delay ? { delay } : {}),
    });
  };

  // A player waiting to be let into a match says so on each of its own data
  // channels, so every other player agrees it is not one of the players the
  // start waits for. Deciding that from the room list alone left each page
  // to guess: a guest whose state arrived before its all-loaded check could
  // count a newcomer the host had excluded, and wait for it for ever.
  const _isWaitingAsLateJoiner = () =>
    !_isSpectator && _playerSlot !== 0 && _phase !== PHASE_RUNNING && (_lateJoin || _awaitingLateJoinState);

  const _declareLateJoiner = () => {
    for (const p of Object.values(_peers)) {
      if (p.dc?.readyState !== 'open') continue;
      try {
        p.dc.send('late-joiner');
      } catch (_) {}
    }
  };

  const handlePeerIsLateJoiner = (remoteSid, peer) => {
    if (_isSpectator || !_isValidPlayerSlot(peer.slot)) return;
    // In a running match a slot that is already playing is not a newcomer.
    if (_phase === PHASE_RUNNING && _slotAlreadyActive(peer.slot)) return;
    peer.emuReady = false;
    _markPendingLateJoinPeer(remoteSid, peer.slot, 'declared by the joiner');
    if (_startCohortSlots?.delete(peer.slot)) {
      _syncLog(`start cohort: slot ${peer.slot} removed, it is a late joiner`);
    }
    checkAllLockstepReady();
  };

  // Leave the late-join path and load as a player who was here at the start.
  const _joinTheStart = (reason) => {
    if (!_awaitingLateJoinState || _isApplyingLateJoinState) return;
    _syncLog(`late-join wait: joining the start instead (${reason})`);
    _awaitingLateJoinState = false;
    _lateJoinLostHost = false;
    _lateJoinLostHostAsks = 0;
    _lateJoin = false;
    _config?.onLateJoinAdmitted?.();
    for (const p of Object.values(_peers)) {
      if (p.dc && p.dc.readyState === 'open') {
        try {
          p.dc.send('emu-ready');
        } catch (_) {}
      }
    }
    checkAllEmuReady();
  };

  const _beginLateJoinWait = () => {
    _awaitingLateJoinState = true;
    _lateJoinLostHost = false;
    _lateJoinLostHostAsks = 0;
    _declareLateJoiner();
    setStatus('Requesting game state...');
    const wait = window.KNCore.startLateJoinWait({
      request: _sendLateJoinRequest,
      retryEveryMs: LATE_JOIN_WAIT_RETRY_MS,
      timeoutMs: LATE_JOIN_WAIT_TIMEOUT_MS,
    });
    _lateJoinWait = wait;
    wait.outcome.then((outcome) => {
      if (_lateJoinWait !== wait) return;
      _lateJoinWait = null;
      if (outcome === 'admitted') _joinTheStart('the host is not running yet');
      if (outcome !== 'timeout') return;
      // I1: the deadline has a recovery action: say so and stop waiting.
      // It does not guess that the host is not running. A running host sends
      // no input to a joiner that is still pending, so "no frames received"
      // looks the same either way; only the host's own answer admits a
      // player to the start.
      _syncLog(`LATE-JOIN-WAIT-TIMEOUT after ${LATE_JOIN_WAIT_TIMEOUT_MS}ms: no answer from the host`);
      KNEvent('late-join-timeout', 'No game state from the host', { waitedMs: LATE_JOIN_WAIT_TIMEOUT_MS });
      setStatus('Could not get the game state from the host — reload to try again');
    });
  };

  // Called only for a message that arrived on the host's own data channel.
  const handleJoinTheStart = () => {
    if (_lateJoinWait) _lateJoinWait.admitted();
    else _joinTheStart('the host is not running yet');
  };

  const handleLateJoinRequest = (msg) => {
    // Only host responds to late-join requests
    if (_playerSlot !== 0) return;
    {
      const capSid = _peerKey(msg.requesterSid);
      if (capSid) _maskCapablePeers.set(capSid, window.KNCore.controllerMask.canScheduleMask(msg.caps));
    }
    if (_phase !== PHASE_RUNNING) {
      // Not running yet: there is no state to send, and this host will not
      // start until that player has loaded. Without an answer both sides
      // waited for ever (specs/room_lifecycle.qnt, admitToStart). Tell the
      // joiner to load as a player who was here at the start.
      // Only while still waiting for players. Once the initial sync has
      // begun the joiner cannot be added to it; its request is repeated and
      // answered with state as soon as this host is running.
      if (_phase !== PHASE_GAME_STARTED && _phase !== PHASE_EMU_READY) return;
      const joinerSid = _peerKey(msg.requesterSid);
      if (!joinerSid || !_peers[joinerSid]) return;
      // A player left out of this start is not taken back into it: the
      // waits no longer count it. Its request is answered with state once
      // this host runs (specs/start_group.qnt, lateJoin).
      if (_leftOutOfStart.has(_peers[joinerSid].slot)) return;
      // Answered on the joiner's own data channel, not through the server
      // relay: any room member can write to the relay, and a forged answer
      // would pull a player out of a real late join. The joiner accepts it
      // only from the connection it holds to slot 0. If the channel is not
      // open yet, the joiner's repeated request gets its answer once it is.
      const joinerDc = _peers[joinerSid].dc;
      if (joinerDc?.readyState !== 'open') return;
      _syncLog(`late-join request from ${joinerSid} before the match is running: admitting to the start`);
      try {
        joinerDc.send('join-the-start');
      } catch (_) {}
      return;
    }
    const requesterSid = _peerKey(msg.requesterSid);
    if (!requesterSid) return;
    const now = performance.now();
    const last = _lateJoinLastSentAt.get(requesterSid) || 0;
    if (now - last < _LATE_JOIN_COOLDOWN_MS) {
      _syncLog(
        `late-join request from ${requesterSid} ignored (cooldown ${Math.round(_LATE_JOIN_COOLDOWN_MS - (now - last))}ms)`,
      );
      return;
    }
    _lateJoinLastSentAt.set(requesterSid, now);
    _lateJoinOfferedDelay.set(
      requesterSid,
      Number.isInteger(msg.delay) && msg.delay > 0 ? clampRollbackDelay(msg.delay) : 0,
    );
    _syncLog(`received late-join request from ${requesterSid}`);
    const name = _knownPlayers[requesterSid]?.playerName || 'A player';
    _config?.onToast?.(`${name} is joining…`, 'info', `late-join:${requesterSid}`);
    setStatus(`${name} is joining...`);
    _lateJoinReadyHandled.delete(requesterSid);
    _pendingLateJoinReadySids.delete(requesterSid);
    sendLateJoinState(requesterSid);
  };

  const resumeLateJoinPause = (source, includeRoster) => {
    if (_lateJoinPausedAt === null) return false;
    _lateJoinPausedAt = null;
    _resetPacingAfterLateJoin();
    if (includeRoster) _broadcastRoster();
    _syncLog(`late-join resume: ${source}${includeRoster ? '' : ' (roster waits for DC)'}`);
    for (const p of Object.values(_peers)) {
      if (p.dc?.readyState === 'open') {
        try {
          p.dc.send('late-join-resume');
        } catch (_) {}
      }
    }
    return true;
  };

  // Host: end the pause once every remaining serve has reported readiness.
  // Deferred DC-open serves keep their deadlines without holding the room.
  const _endLateJoinPauseIfNoneServed = (source) => {
    if ([..._lateJoinServing.keys()].some((sid) => !_pendingLateJoinReadySids.has(sid))) {
      _syncLog(`late-join pause kept (${source}): ${_lateJoinServing.size} joiner(s) still loading`);
      return false;
    }
    return resumeLateJoinPause(source, true);
  };

  const finishLateJoinReady = (source, senderSid = null) => {
    // A joiner's "ready" is for the host. Every other page stays paused
    // until the host says resume: the host may still be paused for another
    // joiner, and a page that ran on would leave it behind.
    if (_playerSlot !== 0) return;
    let newlyHandled = false;
    if (_playerSlot === 0 && senderSid) {
      if (_lateJoinReadyHandled.has(senderSid)) return;
      const peer = _peers[senderSid];
      // A relay emit is not delivery. Dropped players remain excluded until
      // their authenticated ready follows a current emitted serve. Deferred
      // socket readiness retains this evidence until the current DC opens.
      if (_droppedThisMatch.has(senderSid)) {
        const sent = _lateJoinStateSent.get(senderSid);
        const serving = _lateJoinServing.get(senderSid);
        if (
          !sent ||
          sent.epoch !== _syncQueueEpoch ||
          sent.gen !== (_syncQueueGen[senderSid] || 0) ||
          (sent.peer && sent.peer !== peer) ||
          (serving !== sent.serveId && !_pendingLateJoinReadySids.has(senderSid))
        )
          return;
      }
      if (peer?.dc?.readyState !== 'open') {
        if (_pendingLateJoinReadySids.has(senderSid)) return;
        _pendingLateJoinReadySids.add(senderSid);
        // Keep this serve (and its timer) until the current DC opens.
        if ([..._lateJoinServing.keys()].some((sid) => !_pendingLateJoinReadySids.has(sid))) {
          _syncLog(`late-join-ready via ${source}: DC not open for ${senderSid}; another joiner is still loading`);
          return;
        }
        _syncLog(`late-join-ready via ${source}: DC not open for ${senderSid}; resuming existing players`);
        resumeLateJoinPause(`${source} ready from ${senderSid}`, false);
        return;
      }
      _pendingLateJoinReadySids.delete(senderSid);
      _clearPendingLateJoinPeer(senderSid, peer?.slot ?? _knownPlayers[senderSid]?.slot, `ready via ${source}`, {
        activate: true,
      });
      _lateJoinReadyHandled.add(senderSid);
      _droppedThisMatch.delete(senderSid);
      _lateJoinStateSent.delete(senderSid);
      _lateJoinServing.delete(senderSid);
      newlyHandled = true;
    }

    const name = senderSid ? _knownPlayers[senderSid]?.playerName || 'Player' : 'Player';
    const noticeKey = `late-join:${senderSid ?? ''}`;
    if (_lateJoinPausedAt !== null && [..._lateJoinServing.keys()].some((sid) => !_pendingLateJoinReadySids.has(sid))) {
      // Another joiner has yet to load the state captured for this pause.
      // Resuming now would leave it frames behind; its own "ready" or its
      // timer ends the pause.
      _broadcastRoster();
      // The joiner that is now a player was never told of this pause (it is
      // not sent to a joiner being served). It waits with everyone else.
      const readyDc = senderSid ? _peers[senderSid]?.dc : null;
      if (newlyHandled && readyDc?.readyState === 'open') {
        try {
          readyDc.send('late-join-pause');
        } catch (_) {}
      }
      _syncLog(`late-join-ready (${source}) — ${_lateJoinServing.size} joiner(s) still loading, pause kept`);
      if (newlyHandled) _config?.onToast?.(`${name} joined`, 'success', noticeKey);
    } else if (_lateJoinPausedAt !== null) {
      resumeLateJoinPause(`joiner ready (via ${source})`, true);
      if (newlyHandled || senderSid) _config?.onToast?.(`${name} joined`, 'success', noticeKey);
    } else {
      // The Socket.IO ready path may already have resumed the old players.
      // Now that the joiner's DC is open, activate the roster/input slot.
      _resetPacingAfterLateJoin();
      _broadcastRoster();
      _syncLog(`late-join-ready (${source}) — pacing reset + roster broadcast`);
      if (newlyHandled) _config?.onToast?.(`${name} joined`, 'success', noticeKey);
    }
  };

  const _syntheticSidForSlot = (slot) => `synth-${slot}`;

  const _registerSyntheticKnownPlayer = (sid, slot) => {
    _knownPlayers[sid] = { playerName: `Demo P${slot + 1}`, slot };
  };

  const _makeSyntheticDataChannel = () => ({
    readyState: 'open',
    send: () => {},
    close: () => {},
  });

  const _makeSyntheticPeerConnection = () => ({
    connectionState: 'connected',
    close: () => {},
  });

  const createSyntheticPeer = (slot) => {
    const numericSlot = Number(slot);
    if (!_isValidPlayerSlot(numericSlot)) return null;
    const sid = _syntheticSidForSlot(numericSlot);
    const existing = _peers[sid];
    if (existing && existing.synthetic !== true) {
      _syncLog(`synthetic peer collision sid=${sid} slot=${numericSlot}`);
      return null;
    }
    if (existing?.synthetic === true) {
      existing.slot = numericSlot;
      existing.ready = true;
      existing.emuReady = true;
      existing.reconnecting = false;
      existing.startupReconnecting = false;
      existing.dc = existing.dc || _makeSyntheticDataChannel();
      existing.pc = existing.pc || _makeSyntheticPeerConnection();
      _registerSyntheticKnownPlayer(sid, numericSlot);
      _lockstepReadyPeers[sid] = true;
      return existing;
    }

    const peer = {
      slot: numericSlot,
      synthetic: true,
      ready: true,
      emuReady: true,
      reconnecting: false,
      startupReconnecting: false,
      isInitiator: false,
      lastAckFromPeer: -1,
      lastFrameFromPeer: -1,
      lastAckAdvanceTime: 0,
      rttSamples: [],
      _rttSamples: [],
      delayValue: 0,
      rbDc: null,
      syncDc: null,
      dc: _makeSyntheticDataChannel(),
      pc: _makeSyntheticPeerConnection(),
    };
    _peers[sid] = peer;
    KNState.peers = _peers;
    _registerSyntheticKnownPlayer(sid, numericSlot);
    _lockstepReadyPeers[sid] = true;
    _syncLog(`synthetic peer created sid=${sid} slot=${numericSlot}`);
    return peer;
  };

  const ensureSyntheticPeer = (slot) => {
    const numericSlot = Number(slot);
    if (!_isValidPlayerSlot(numericSlot)) return null;
    const sid = _syntheticSidForSlot(numericSlot);
    const existing = _peers[sid];
    if (existing?.synthetic === true) {
      _registerSyntheticKnownPlayer(sid, numericSlot);
      _lockstepReadyPeers[sid] = true;
      return existing;
    }
    return createSyntheticPeer(numericSlot);
  };

  const _isSyntheticOnlyInitialSyncSkip = () =>
    _config?.skipInitialStateSync === true &&
    _playerSlot === 0 &&
    Object.keys(_peers).length > 0 &&
    Object.values(_peers).every((peer) => peer?.synthetic === true);

  const _restoreSyntheticKnownPlayers = () => {
    for (const [sid, peer] of Object.entries(_peers)) {
      if (peer?.synthetic === true && _isValidPlayerSlot(peer.slot)) {
        _registerSyntheticKnownPlayer(sid, peer.slot);
      }
    }
  };

  const _recordSyntheticRtt = (peer, observedRttMs) => {
    if (!peer?.synthetic || !(observedRttMs > 0)) return;
    if (!peer._rttSamples) peer._rttSamples = [];
    peer._rttSamples.push(observedRttMs);
    while (peer._rttSamples.length > 20) peer._rttSamples.shift();
    peer.rttSamples = peer._rttSamples.slice().sort((a, b) => a - b);
  };

  // -- users-updated ---------------------------------------------------------

  // A player's Socket.IO id changes whenever their signaling socket
  // reconnects (a server restart or deploy, a network blip) while their page,
  // emulator and WebRTC connection keep running. Peers stay keyed by the id
  // they connected under: _knownPlayers keeps that key, with the player's
  // current id in .socketId, so signals still reach them.
  const _ownSids = new Set();
  // This page's persistent player id (config.persistentId): the roster's key
  // for it, known whether or not the signaling socket is up.
  let _ownPlayerId = '';
  let _lastUsersUpdated = null;

  // The _peers key for a player's current Socket.IO id.
  const _peerKey = (sid) => {
    if (!sid || _peers[sid]) return sid;
    for (const [key, info] of Object.entries(_knownPlayers)) {
      if (info.socketId === sid) return key;
    }
    return sid;
  };

  const _isOwnSid = (sid) => !!sid && (sid === socket?.id || _ownSids.has(sid));

  // Does the mesh need a new connection to this roster player? The decision
  // is KNCore.meshHealTargets (web/src/roster.ts), proved never to return one
  // of our own ids: the host once opened a connection to itself here and
  // stalled on input from its own slot. The line below it is the same rule,
  // used only if the bundle did not load.
  const _needsMeshHeal = (sid, healthy, reconnecting) => {
    const targets = window.KNCore?.meshHealTargets;
    if (targets) {
      const ownSids = [..._ownSids];
      if (socket?.id) ownSids.push(socket.id);
      return targets([{ sid, healthy, reconnecting }], ownSids).length > 0;
    }
    return !_isOwnSid(sid) && !healthy && !reconnecting;
  };

  // Mesh health check (~5s): reconcile _knownPlayers (server truth) against
  // actual DC state. Re-initiate connections to players the server says are
  // in the room but we have no working DC to. This catches zombie peers,
  // failed initial connections, and silent DC deaths that no event fires for.
  // Run every 300 frames from both parts of tick(): the C-rollback branch
  // (every match on the patched core, #232's lockstep mode included) and the
  // JS lockstep path. Before it ran on C ticks, a channel that died with no
  // event left the player a phantom for the rest of the match
  // (specs/mesh_heal.qnt, aDeadChannelIsNeverForgotten). Once per frame: a
  // frozen sim ticks on the same frame.
  let _lastMeshHealthFrame = -1;
  // Called on every tick. Any frame that is not a check's
  // forgets the last one, so a new match or a resync that goes back past a
  // checked frame checks it again.
  const _meshHealthTick = () => {
    if (_frameNum <= 0 || _frameNum % 300 !== 0) {
      _lastMeshHealthFrame = -1;
      return;
    }
    if (_lastMeshHealthFrame === _frameNum) return;
    _lastMeshHealthFrame = _frameNum;
    _meshHealthCheck();
  };
  const _meshHealthCheck = () => {
    for (const [sid, info] of Object.entries(_knownPlayers)) {
      if (_isPeerPendingLateJoin(sid)) continue;
      // Dropped in this match: added back here it would be an entry outside
      // the roster, fed but never waited for. It comes back as a late joiner.
      if (_playerSlot === 0 && _droppedThisMatch.has(_peerKey(sid))) continue;
      // A phantom is healed too when its channel does not read open: on a
      // C tick the sim is frozen from ROLLBACK_STALL_MS until the player is
      // a phantom, so the first check after a silent death nearly always
      // finds one (specs/mesh_heal.qnt, mesh_heal_c_tick_only). A phantom
      // whose channel reads open is left to its inputs (_needsMeshHeal).
      const p = _peers[sid];
      // Skips our own entry (under any id we have had: while the
      // signaling socket is down socket.id is undefined, and after it
      // reconnects the roster still lists us under the old id until
      // users-updated arrives), a peer with an open DC, and a reconnect
      // already in progress.
      if (!_needsMeshHeal(sid, p?.dc?.readyState === 'open', !!p?.reconnecting)) continue;
      const pcState = p?.pc?.connectionState;
      _syncLog(
        `MESH-HEAL f=${_frameNum} slot=${info.slot} sid=${sid} pc=${pcState ?? 'gone'} dc=${p?.dc?.readyState ?? 'none'}`,
      );
      // One-side heal rule: the lower slot resets its entry and offers; the
      // higher slot treats the dead channel as a noticed drop (reconnecting,
      // 45s give-up armed) and waits for that offer.
      const offers = _shouldOfferOnHeal(_playerSlot, info.slot);
      if (offers && p && _playerSlot !== 0 && _playerSlot < info.slot) {
        try {
          p.pc.close();
        } catch (_) {}
        resetPeerState(p.slot, 'mesh-heal', { peer: p, sid });
        _handlePeerDisconnect(sid, p);
      } else if (offers || !p) {
        if (!offers) {
          _syncLog(`MESH-HEAL f=${_frameNum} slot=${info.slot} sid=${sid}: no entry to wait on, offering`);
        }
        if (p) {
          try {
            p.pc.close();
          } catch (_) {}
          // I2: route per-peer cleanup through resetPeerState before
          // dropping the _peers entry.
          resetPeerState(p.slot, 'mesh-heal', { peer: p, sid });
          delete _peers[sid];
        }
        createPeer(sid, info.slot, true);
        sendOffer(sid, { reconnect: true });
      } else {
        _syncLog(`MESH-HEAL-WAIT f=${_frameNum} slot=${info.slot} sid=${sid}: the lower slot offers`);
        if (p.isInitiator) {
          try {
            p.pc.close();
          } catch (_) {}
        }
        if (!p.reconnecting) _handlePeerDisconnect(sid, p);
      }
    }
  };

  const _peerConnectionLive = (peer) =>
    peer?.pc?.connectionState === 'connected' && (peer.dc?.readyState === 'open' || peer.rbDc?.readyState === 'open');

  // The _peers key for a roster player: their current id, unless the same
  // player (persistentId) in the same slot is still connected to us under an
  // earlier id, in which case that connection is kept.
  const _rosterKey = (pid, p, prevKnown) => {
    const sid = p.socketId;
    // The decision is KNCore.rosterKey (web/src/peer-identity.ts), whose
    // search for a live connection of the same player is proved, and whose
    // orderings are model-checked in specs/peer_identity.qnt.
    const connections = Object.entries(_peers).map(([key, peer]) => ({
      key,
      slot: peer.slot,
      persistentId: peer.persistentId || '',
      live: _peerConnectionLive(peer),
    }));
    const previouslyKnown = Object.entries(prevKnown).map(([key, info]) => ({
      key,
      persistentId: info.persistentId || '',
      socketId: info.socketId,
    }));
    const key = window.KNCore.rosterKey(
      { persistentId: pid, socketId: sid, slot: p.slot },
      sid === socket?.id,
      connections,
      previouslyKnown,
    );
    if (key !== sid && prevKnown[key]?.socketId !== sid) {
      _syncLog(`onUsersUpdated: slot ${p.slot} is ${sid} on the server now; keeping connection ${key}`);
    }
    return key;
  };

  // Record on each player connection which player (persistentId) it belongs
  // to. It lives on the _peers entry, so it goes when the entry does.
  const _tagPeerIdentities = () => {
    for (const [key, info] of Object.entries(_knownPlayers)) {
      if (_peers[key] && info.persistentId) _peers[key].persistentId = info.persistentId;
    }
  };

  // Socket stand-in for messages addressed to a peer: WebRTC signals
  // (`target`) and targeted data messages (`targetSid`) go to the player's
  // current Socket.IO id rather than the _peers key they are addressed to.
  // The server delivers them only to an id that is connected now.
  const _currentSid = (key) => _knownPlayers[key]?.socketId || key;
  const _signalSocket = {
    emit: (event, data) => {
      if (event === 'webrtc-signal') {
        // A signal that does not name its attempt is for the connection the entry has now.
        const attemptId = data.attemptId ?? _peers[data.target]?.pc?._knAttempt ?? null;
        data = attemptId
          ? { ...data, attemptId, target: _currentSid(data.target) }
          : { ...data, target: _currentSid(data.target) };
      } else if (event === 'data-message' && data.targetSid) data = { ...data, targetSid: _currentSid(data.targetSid) };
      return socket.emit(event, data);
    },
  };

  const _evictPeer = (sid, reason) => {
    const peer = _peers[sid];
    if (!peer) return;
    try {
      peer.pc?.close();
    } catch (_) {}
    clearPeerReconnectTimers(peer);
    // I2: route per-peer cleanup through resetPeerState before
    // dropping the _peers entry.
    resetPeerState(peer.slot, reason, { peer, sid });
    delete _peers[sid];
    delete _lockstepReadyPeers[sid];
  };

  const onUsersUpdated = (data) => {
    const { players = {}, spectators = {} } = data;
    _lastUsersUpdated = data;
    if (socket?.id) _ownSids.add(socket.id);

    // Rebuild known players map, keyed by each player's _peers key
    const prevKnown = _knownPlayers;
    _knownPlayers = {};
    for (const [pid, p] of Object.entries(players)) {
      _knownPlayers[_rosterKey(pid, p, prevKnown)] = {
        slot: p.slot,
        playerName: p.playerName,
        socketId: p.socketId,
        persistentId: pid,
      };
    }
    _restoreSyntheticKnownPlayers();
    _tagPeerIdentities();
    _dropPendingLateJoinPeersMissingFromRoster(players);

    // Update my slot from server (handles spectator -> player transition).
    // This page's own entry is found by its player id too: while the
    // signaling socket is down socket.id is undefined.
    const myPlayerEntry =
      (_ownPlayerId && players[_ownPlayerId]) || Object.values(players).find((p) => p.socketId === socket.id);
    if (myPlayerEntry) {
      if (_isSpectator) {
        _syncLog(`transitioned from spectator to player, slot: ${myPlayerEntry.slot}`);
        _isSpectator = false;
        window._isSpectator = false;
      }
      _playerSlot = myPlayerEntry.slot;
      window._playerSlot = _playerSlot;
    }

    // Who is a peer is KNCore.rosterPeers (web/src/roster.ts, proved): never
    // an entry under a socket id this page has had, in its own slot, or with
    // its own player id. Comparing with socket.id alone took this page's own
    // entry for a peer whenever the engine started with the socket down (a
    // late joiner the host dropped, restarting: lifecycle-e2e
    // late-join-drop-during-serve), and it offered to itself all match.
    const rosterEntries = Object.entries(players);
    if (socket?.id) _ownSids.add(socket.id);
    const otherPlayers = window.KNCore.rosterPeers(
      rosterEntries.map(([pid, p]) => ({
        sid: p.socketId ?? '',
        slot: Number.isInteger(p.slot) ? p.slot : -1,
        player: pid,
      })),
      [..._ownSids],
      !_isSpectator && Number.isInteger(_playerSlot) ? _playerSlot : -1,
      _ownPlayerId || '',
    ).map((index) => rosterEntries[index][1]);
    const existingPeerSids = Object.keys(_peers);
    _syncLog(
      `onUsersUpdated: ${Object.keys(players).length} players, ${otherPlayers.length} others, ` +
        `mySlot=${_playerSlot}, lateJoin=${_lateJoin}, running=${_phase === PHASE_RUNNING}, spectator=${_isSpectator}, ` +
        `existingPeers=[${existingPeerSids.join(',')}]`,
    );

    // Establish mesh connections to other players
    // Normal: lower slot initiates (creates data channel + sends offer)
    // Late-join: joiner always initiates (host's offer would arrive before listener is ready)
    // Running host: DON'T initiate to new players — let them initiate after their init()
    for (const p of otherPlayers) {
      // Held in a running match, and also once the initial sync has begun:
      // that player was not sent the state and the ready barrier must not
      // wait for them (specs/room_lifecycle.qnt, startIsNotHeldUpByALateJoiner).
      const running = _phase === PHASE_RUNNING;
      const syncBegun = !!_startCohortSlots && (_phase === PHASE_SYNCING || _phase === PHASE_LOCKSTEP_READY);
      const held = window.KNCore.heldAsLateJoiner(
        running,
        syncBegun,
        !!_startCohortSlots?.has(p.slot),
        _slotAlreadyActive(p.slot),
      );
      // Left out of this start (specs/start_group.qnt): held as a late joiner
      // too, until the match runs and the late join takes it.
      const leftOut = !running && _leftOutOfStart.has(p.slot);
      const shouldHoldForLateJoin = !_lateJoin && !_isSpectator && _isValidPlayerSlot(p.slot) && (held || leftOut);

      const key = _peerKey(p.socketId);
      if (_peers[key]) {
        _syncLog(`onUsersUpdated: peer ${key} (slot ${p.slot}) already exists, skipping`);
        _peers[key].slot = p.slot;
        if (shouldHoldForLateJoin) {
          _markPendingLateJoinPeer(key, p.slot, 'users-updated existing running peer');
        } else if (_activeRoster?.has(p.slot)) {
          _clearPendingLateJoinPeer(key, p.slot, 'users-updated active roster');
        }
        continue;
      }

      // Evict zombie peers: if another SID already holds this slot, the old
      // connection is stale (the player reloaded, or reconnected with a new
      // Socket.IO ID and the connection didn't survive — _rosterKey keeps a
      // live one). Clean up the old entry so _peers never has duplicate slots.
      if (p.slot !== null && p.slot !== undefined) {
        for (const [oldSid, oldPeer] of Object.entries(_peers)) {
          if (oldSid !== p.socketId && oldPeer.slot === p.slot) {
            _syncLog(`onUsersUpdated: evicting zombie peer ${oldSid} (slot ${p.slot}) — replaced by ${p.socketId}`);
            _evictPeer(oldSid, 'zombie-eviction');
          }
        }
      }

      let shouldInitiate;
      let reason;
      if (_lateJoin && !_isSpectator) {
        shouldInitiate = true;
        reason = 'late-joiner always initiates';
      } else if (_phase === PHASE_RUNNING) {
        shouldInitiate = false;
        reason = 'running — wait for late-joiner offer';
      } else if (shouldHoldForLateJoin) {
        shouldInitiate = false;
        reason = leftOut
          ? 'left out of the start — wait for its late-join offer'
          : 'initial sync under way — wait for late-joiner offer';
      } else if (_isSpectator) {
        shouldInitiate = false;
        reason = 'spectator never initiates';
      } else {
        shouldInitiate = _playerSlot < p.slot;
        reason = `slot comparison: ${_playerSlot} < ${p.slot} = ${shouldInitiate}`;
      }
      _syncLog(`onUsersUpdated: new peer ${p.socketId} slot=${p.slot}, initiate=${shouldInitiate} (${reason})`);
      if (shouldHoldForLateJoin) _markPendingLateJoinPeer(p.socketId, p.slot, 'users-updated running peer');

      createPeer(p.socketId, p.slot, shouldInitiate);
      if (shouldInitiate) sendOffer(p.socketId);
    }
    _tagPeerIdentities();

    // Players initiate connections to spectators
    if (!_isSpectator) {
      const specList = Object.values(spectators);
      for (const s of specList) {
        if (s.socketId === socket.id) continue;
        if (_peers[s.socketId]) continue;
        createPeer(s.socketId, null, true);
        sendOffer(s.socketId);
      }
    }

    // A player at the ROM prompt (gameStartPlan's askForRom: it said so,
    // `romPrompt`) while the host's ROM is not shared will not answer before
    // it has one: the host leaves it out of the start at once rather than
    // after the startup retries (specs/start_group.qnt, ROM_PROMPT_LEAVES_OUT).
    // Not a player merely without a ROM yet (a page that reloaded, before its
    // rom-ready arrives).
    if (_playerSlot === 0 && !_isSpectator && _phase < PHASE_RUNNING && data.romSharing === false) {
      for (const p of otherPlayers) {
        if (p.romPrompt === true) _leaveOutOfStart(_peerKey(p.socketId), 'it is at the ROM prompt');
      }
    }

    _applyControllerPresentMask('users-updated');

    // Notify controller
    _config?.onPlayersChanged?.(data);
  };

  // -- WebRTC multi-peer mesh ------------------------------------------------

  const STARTUP_CONNECT_TIMEOUT_MS = 8000;
  const STARTUP_CONNECT_MAX_ATTEMPTS = 3;

  const clearStartupConnectWatchdog = (peer) => {
    if (peer?._startupConnectTimer) {
      clearTimeout(peer._startupConnectTimer);
      peer._startupConnectTimer = null;
    }
  };

  // This page is a connection's initiator still in its startup connect: before
  // the game sequence, and, for a page in the start (not joining late), until
  // its match runs. The watchdog runs while it is, and a connection lost then
  // is retried like one that never opened and given up on by the watchdog's
  // rule (specs/start_group.qnt, DEADLINE_UNTIL_RUNNING, LOST_IS_RETRIED):
  // dropped without a word once the game sequence had started, the other
  // guests kept waiting for that player.
  const _inStartupConnect = () => _phase < PHASE_GAME_STARTED || (!_lateJoin && _phase < PHASE_RUNNING);

  // A guest's own deadline on its channel to the host (specs/start_group.qnt,
  // rejoinLate). The page's, not a connection's, so it does not go with a
  // connection that fails (GUEST_DEADLINE_ON_LOSS). Armed when this page's
  // engine starts as a guest in the start, and again whenever it loses its
  // channel to the host before its match runs; restarted at each offer the
  // host sends, so it runs out only after the host's give-up, which comes one
  // attempt (8 s) after the host's last offer: measured from something both
  // pages see, not from each page's own start. Ended when the channel opens,
  // the match runs, or the engine stops. With no channel to the host when it
  // runs out, the host started without this page, which joins the match late
  // instead of waiting for an offer that does not come. Effect code
  // (web/src/start-deadline.ts).
  const STARTUP_HOST_ANSWER_DEADLINE_MS = STARTUP_CONNECT_TIMEOUT_MS * (STARTUP_CONNECT_MAX_ATTEMPTS + 1);
  const STARTUP_HOST_AFTER_OFFER_MS = STARTUP_CONNECT_TIMEOUT_MS * 2;
  let _hostAnswerWait = null;
  // The host's peer whose channel is open, if any.
  const _hostOpenPeer = () => Object.values(_peers).find((p) => p.slot === 0 && p.dc?.readyState === 'open');
  const _hostChannelOpen = () => !!_hostOpenPeer();
  const _hostInputHeard = new WeakMap();
  const hostGameConnected = () => {
    const peer = _peerEntryForSlot(0)?.[1];
    const pc = peer?.pc;
    if (!pc) return false;
    return window.KNCore.hostGameConnected(
      pc.connectionState,
      pc.iceConnectionState,
      peer.dc?.readyState === 'open' || peer.rbDc?.readyState === 'open',
      _hostInputHeard.get(pc)?.at,
      performance.now(),
    );
  };
  const _armHostAnswerDeadline = (deadlineMs, after) => {
    if (_playerSlot === 0 || _isSpectator || _lateJoin || _phase >= PHASE_RUNNING) return;
    if (_hostChannelOpen()) return;
    _hostAnswerWait?.cancel();
    const wait = window.KNCore.startGroup.startDeadline({
      deadlineMs,
      onDeadline: () => {
        if (_hostAnswerWait !== wait) return;
        _hostAnswerWait = null;
        const rejoin = window.KNCore.startGroup.rejoinsLate(
          _playerSlot === 0,
          _phase >= PHASE_RUNNING,
          _lateJoin,
          _hostChannelOpen(),
        );
        if (!rejoin) return;
        const host = Object.values(_peers).find((p) => p.slot === 0);
        _syncLog(
          `START-REJOIN-LATE: no channel to the host ${deadlineMs}ms after ${after} ` +
            `(pc=${host?.pc?.connectionState ?? 'none'} dc=${host?.dc?.readyState ?? 'none'}): joining late`,
        );
        _config?.onLeftOutOfStart?.();
      },
    });
    _hostAnswerWait = wait;
  };
  // `done`: the channel opened or the match runs; otherwise the engine stopped.
  const _endHostAnswerDeadline = (done) => {
    const wait = _hostAnswerWait;
    _hostAnswerWait = null;
    if (!wait) return;
    if (done) wait.done();
    else wait.cancel();
  };

  // The start group: who this page waits for before its match runs
  // (specs/start_group.qnt). The host decides it. A player its startup
  // deadline gives up on, or one that says it has no ROM while the host's is
  // not shared, is left out: its connection is closed and it is held as a
  // late joiner, so no wait counts it, and it comes back through the late
  // join. The host tells the others (`left-out:<slot>`, now and on each
  // channel that opens later), who stop waiting for it too. A guest never
  // leaves anyone out itself: two guests that cannot reach each other would
  // run with different players. The slots left out of this start:
  const _leftOutOfStart = new Set();

  // The players this page's start waits for, as [key, peer]: every player
  // connection not held as a late joiner and not left out (start-group.ts,
  // countedByStartGates). The emu-ready wait, the ready barrier, the host's
  // "anyone left?" and its load deadline all ask this.
  const _startGroupPeers = () =>
    Object.entries(_peers).filter(([key, p]) =>
      window.KNCore.startGroup.countedByStartGates(
        _isValidPlayerSlot(p.slot),
        _isPeerPendingLateJoin(key, p),
        _leftOutOfStart.has(p.slot),
      ),
    );

  // When this page's engine started (the game start): a guest's word that it
  // cannot reach another counts only once its own deadline could have given
  // up (leavesOutUnreachable).
  let _startedAt = 0;

  // The host's load deadline measures each player from its last start step
  // (specs/start_group.qnt, NO_PROGRESS): its channel opening, its
  // emu-ready, its lockstep-ready (by slot), the deadline's arming, and the
  // host's own readiness, which every player then waits on. Cleared with the
  // peer (resetPeerState), at stop and when the match runs.
  const _startSteps = new Map(); // slot -> performance.now()
  let _startArmedAt = 0;
  let _hostReadyAt = 0;
  const _noteStartStep = (slot) => {
    if (_playerSlot !== 0 || !_isValidPlayerSlot(slot) || _phase >= PHASE_RUNNING) return;
    _startSteps.set(slot, performance.now());
  };
  const _clearStartSteps = () => {
    _startSteps.clear();
    _startArmedAt = 0;
    _hostReadyAt = 0;
  };

  // Stop waiting for the player in `slot`: it is held as a late joiner, under
  // each key this page knows it by. Its connection is closed, not only
  // forgotten: an attempt still in its ICE checks would open after the
  // give-up, and that player would wait on a channel to a page that no longer
  // counts it (specs/start_group.qnt, GIVE_UP_CLOSES). Unless `close` is
  // false: the host keeps the open channel of a player that answered, so that
  // it hears it is out; its page's restart closes it.
  const _dropFromStart = (slot, reason, { close = true } = {}) => {
    for (const [sid, peer] of Object.entries(_peers)) {
      if (peer.slot !== slot || peer.synthetic) continue;
      if (close) {
        hardDisconnectPeer(sid, { quiet: true });
        try {
          peer.pc?.close();
        } catch (_) {}
      } else {
        _keepOpenForTheWord(sid, slot);
      }
      _markPendingLateJoinPeer(sid, slot, reason);
    }
    for (const [sid, info] of Object.entries(_knownPlayers)) {
      if (info?.slot === slot) _markPendingLateJoinPeer(sid, slot, reason);
    }
    if (_startCohortSlots?.delete(slot)) _syncLog(`start cohort: slot ${slot} removed, it is left out`);
  };

  // A player the host left out keeps its channel open for the word
  // (`left-out:`), and its page's restart closes it. A page that never
  // restarts (a frozen tab, a page from before `left-out:`) would keep it open
  // for the whole session, counted by pings, rosters and broadcasts: past
  // LEFT_OUT_RESTART_MS the host closes it itself (I1), and the player stays
  // held as a late joiner. The connections kept open, by socket id: each
  // ends with its peer (resetPeerState, I2) and at stop.
  const LEFT_OUT_RESTART_MS = 30000;
  const _leftOutKeptOpen = new Map(); // sid -> startDeadline handle
  const _endKeptOpen = (sid) => {
    const wait = _leftOutKeptOpen.get(sid);
    if (!wait) return;
    _leftOutKeptOpen.delete(sid);
    wait.cancel();
  };
  const _keepOpenForTheWord = (sid, slot) => {
    if (_leftOutKeptOpen.has(sid)) return;
    const wait = window.KNCore.startGroup.startDeadline({
      deadlineMs: LEFT_OUT_RESTART_MS,
      onDeadline: () => {
        if (_leftOutKeptOpen.get(sid) !== wait) return;
        _leftOutKeptOpen.delete(sid);
        const peer = _peers[sid];
        if (!peer) return;
        _syncLog(`START-LEFT-OUT-CLOSED sid=${sid} slot=${slot}: its page did not restart in ${LEFT_OUT_RESTART_MS}ms`);
        hardDisconnectPeer(sid, { quiet: true });
        try {
          peer.pc?.close();
        } catch (_) {}
        // Still held as a late joiner: the late join takes it if it comes back.
        _markPendingLateJoinPeer(sid, slot, 'left out of the start');
        for (const [knownSid, info] of Object.entries(_knownPlayers)) {
          if (info?.slot === slot) _markPendingLateJoinPeer(knownSid, slot, 'left out of the start');
        }
      },
    });
    _leftOutKeptOpen.set(sid, wait);
  };

  // A guest that cannot reach another guest tells the host
  // (`unreachable:<slot>`), and says it again every
  // STARTUP_CONNECT_TIMEOUT_MS until the host has left that player out, the
  // two can reach each other after all, or the match runs, at most
  // UNREACHABLE_REPORTS times. The host takes the word only once its own
  // give-up could have come (leavesOutUnreachable): a word said once, too
  // soon (a failed connection retried at once, a host that started later),
  // was lost, and both players were left out at the load deadline. Stopping
  // the engine stops it, this page's own leave-out included (its restart).
  const UNREACHABLE_REPORTS = 6;
  const _unreachableReports = new Map(); // slot -> Polling
  const _stopUnreachableReports = () => {
    for (const report of _unreachableReports.values()) report.cancel();
    _unreachableReports.clear();
  };
  const _reportUnreachable = (slot) => {
    if (_unreachableReports.has(slot)) return;
    const report = window.KNCore.startGroup.sayUntilHeard({
      everyMs: STARTUP_CONNECT_TIMEOUT_MS,
      times: UNREACHABLE_REPORTS,
      heard: () =>
        _phase >= PHASE_RUNNING ||
        _leftOutOfStart.has(slot) ||
        Object.values(_peers).some((p) => p.slot === slot && p.dc?.readyState === 'open'),
      say: (n) => {
        const host = _hostOpenPeer();
        if (!host) return;
        try {
          host.dc.send(`unreachable:${slot}`);
          _syncLog(`START-UNREACHABLE: told the host slot ${slot} cannot be reached (${n + 1}/${UNREACHABLE_REPORTS})`);
        } catch (e) {
          _syncLog(`START-UNREACHABLE: telling the host slot ${slot} cannot be reached failed: ${e}`);
        }
      },
    });
    _unreachableReports.set(slot, report);
    void report.result.then(() => {
      if (_unreachableReports.get(slot) === report) _unreachableReports.delete(slot);
    });
  };

  // The host leaves a player out of the start. False when this page is not
  // the host, the match already runs, the player is already out, or it
  // answered (its channel open) and can play: `cannotPlay`, it missed the
  // load deadline or another guest cannot reach it.
  // `settle`: go on with the start now; false while leaving out several.
  const _leaveOutOfStart = (sid, reason, { cannotPlay = false, settle = true } = {}) => {
    const rules = window.KNCore.startGroup;
    const peer = _peers[sid];
    const slot = peer?.slot ?? _knownPlayers[sid]?.slot;
    const channelOpen = peer?.dc?.readyState === 'open';
    const leaves = rules.leavesOut(
      _playerSlot === 0 && !_isSpectator,
      _phase >= PHASE_RUNNING,
      _isValidPlayerSlot(slot) && slot !== _playerSlot && !peer?.synthetic,
      channelOpen,
      cannotPlay,
      _leftOutOfStart.has(slot),
    );
    if (!leaves) return false;
    if (_config?.matchReturn && !_config.matchReturn.playing) {
      _returnFailed('An original player could not join the saved game');
      return false;
    }
    _leftOutOfStart.add(slot);
    _syncLog(`START-LEFT-OUT sid=${sid} slot=${slot} reason=${reason}`);
    const name = _knownPlayers[sid]?.playerName || `P${slot + 1}`;
    _config?.onToast?.(`Starting without ${name} — they can join once ready`);
    // Every player hears it, the one left out included: a player that
    // answered keeps its channel so the word reaches it, and joins late
    // (web/src/start-group.ts, leftOutItself); its page's restart closes the
    // channel. One whose channel never opened is closed now.
    for (const other of Object.values(_peers)) {
      if (other.dc?.readyState !== 'open') continue;
      try {
        other.dc.send(`left-out:${slot}`);
      } catch (_) {}
    }
    _dropFromStart(slot, reason, { close: !channelOpen });
    if (settle) _settleStartGroup();
    return true;
  };

  // Go on with the start once the start group has changed.
  const _settleStartGroup = () => {
    const rules = window.KNCore.startGroup;
    const waitingFor = _startGroupPeers().length;
    if (rules.startsAlone(true, _phase >= PHASE_GAME_STARTED, waitingFor)) {
      // Nobody left to wait for: start alone, as with no other player.
      _syncLog('START-ALONE: every other player is left out of the start');
      _rttComplete = true;
      startGameSequence();
    } else {
      checkAllEmuReady();
      checkAllLockstepReady();
    }
  };

  // I1 deadline: the host's wait for its start group, from when the host has
  // loaded its own emulator until its match runs (both the emu-ready wait and
  // the ready barrier). Before it, a player that answered but never loaded (a
  // core that crashed, a tab frozen after it connected, a page from before
  // `left-out:` still waiting for a player the host left out) held the start
  // for ever. Effect code (web/src/start-deadline.ts), armed again after each
  // run until the match runs (specs/start_group.qnt, DEADLINE_LIVE). A run
  // leaves out each player behind (behindTheStart) that has made no start
  // step for a whole window (missedLoadDeadline, NO_PROGRESS): a player still
  // loading, or still taking the host's state in, stays. Each player left out
  // is told so and joins late. Then the run goes on with the start whether or
  // not it left anyone out: a wait nothing else would look at again moves on
  // here.
  // Test-only: `&knStartLoadMs=` shortens the window so a browser test can
  // see a run (as `knperf=light` and `screenshots=off` change what a page
  // does for tests). It only shortens, and never below 5 s: a host can
  // already leave players out, and this only brings that sooner.
  const START_LOAD_DEADLINE_MS = (() => {
    const DEFAULT_MS = 60000;
    if (!_isLocalDev) return DEFAULT_MS;
    const asked = Number(_urlParams.get('knStartLoadMs'));
    if (!_urlParams.has('knStartLoadMs') || !Number.isFinite(asked)) return DEFAULT_MS;
    return Math.min(DEFAULT_MS, Math.max(5000, Math.floor(asked)));
  })();
  // The next run comes no sooner than this after the last.
  const START_LOAD_RECHECK_MIN_MS = 1000;
  const INITIAL_CORE_WAIT_MS = 5000;
  let _startLoadWait = null;
  let _initialCoreWait = null;
  const _armStartLoadDeadline = (deadlineMs = START_LOAD_DEADLINE_MS) => {
    if (_startLoadWait || _isSpectator || _playerSlot !== 0 || _phase >= PHASE_RUNNING) return;
    if (!_startArmedAt) _startArmedAt = performance.now();
    const wait = window.KNCore.startGroup.startDeadline({
      deadlineMs,
      onDeadline: () => {
        if (_startLoadWait !== wait) return;
        _startLoadWait = null;
        _onStartLoadDeadline();
      },
    });
    _startLoadWait = wait;
  };
  // `loaded`: the match runs; otherwise the engine stopped.
  const _endStartLoadWait = (loaded) => {
    _initialCoreWait?.cancel();
    _initialCoreWait = null;
    const wait = _startLoadWait;
    _startLoadWait = null;
    if (!wait) return;
    if (loaded) wait.done();
    else wait.cancel();
  };
  const _onStartLoadDeadline = () => {
    if (_phase >= PHASE_RUNNING || _isSpectator || _playerSlot !== 0) return;
    const rules = window.KNCore.startGroup;
    const now = performance.now();
    const hostReady = _phase >= PHASE_LOCKSTEP_READY;
    const missed = [];
    let nextDueMs = START_LOAD_DEADLINE_MS;
    for (const [sid, p] of _startGroupPeers()) {
      const behind = rules.behindTheStart(!!p.emuReady, hostReady, !!_lockstepReadyPeers[sid]);
      const lastStep = Math.max(_startSteps.get(p.slot) ?? 0, _startArmedAt, _hostReadyAt);
      const sinceStepMs = Math.max(0, Math.floor(now - lastStep));
      if (rules.missedLoadDeadline(behind, sinceStepMs, START_LOAD_DEADLINE_MS)) missed.push(sid);
      else if (behind) nextDueMs = Math.min(nextDueMs, START_LOAD_DEADLINE_MS - sinceStepMs);
    }
    _syncLog(
      `START-LOAD-DEADLINE phase=${_phase} hostReady=${hostReady} ` +
        `missed=[${missed.map((sid) => _peers[sid]?.slot).join(',')}] next=${Math.max(START_LOAD_RECHECK_MIN_MS, nextDueMs)}ms`,
    );
    for (const sid of missed) {
      const reason = _peers[sid]?.emuReady ? 'it did not get ready in time' : 'it did not load in time';
      _leaveOutOfStart(sid, reason, { cannotPlay: true, settle: false });
    }
    _settleStartGroup();
    _armStartLoadDeadline(Math.max(START_LOAD_RECHECK_MIN_MS, nextDueMs));
  };

  const _lockstepChannelRegistries = new WeakMap();
  const _ownsPeerConnection = (remoteSid, peer, pc) => _peers[remoteSid] === peer && peer.pc === pc;
  const _acceptLockstepChannel = (peer, ch, verified) =>
    !!peer && peer.pc === ch._knPc && ch.readyState === 'open' && (verified !== true || peer.dc === ch);

  const _adoptLockstepChannel = (remoteSid, peer, pc, ch) => {
    if (!_ownsPeerConnection(remoteSid, peer, pc)) return;
    let registry = _lockstepChannelRegistries.get(pc);
    if (!registry) {
      registry = { channels: new Map(), activated: null };
      _lockstepChannelRegistries.set(pc, registry);
    }
    if (registry.channels.has(ch)) return;
    // A browser can enter closed before dispatching its close callback.
    // Retire those records before deciding whether the bounded set is full.
    for (const candidate of registry.channels.keys()) {
      if (candidate.readyState === 'closed') registry.channels.delete(candidate);
    }
    if (registry.channels.size >= 4) return;
    ch._knPc = pc;
    if (!peer.dc || peer.dc._knPc !== pc) peer.dc = ch;
    const handlers = setupDataChannel(remoteSid, ch);
    registry.channels.set(ch, handlers);
    const selectOpen = () => {
      if (!_ownsPeerConnection(remoteSid, peer, pc)) return false;
      let selected = null;
      let lowestId = Infinity;
      // Simultaneous offers can produce two channels on the same connection.
      // The SCTP stream ID is shared by its two endpoints, unlike arrival order
      // or whether our browser created it. Both sides pick the same open lane.
      for (const candidate of registry.channels.keys()) {
        if (candidate.readyState !== 'open') continue;
        const id = Number.isInteger(candidate.id) && candidate.id >= 0 ? candidate.id : Infinity;
        if (!selected || id < lowestId) {
          selected = candidate;
          lowestId = id;
        }
      }
      if (!selected) return false;
      peer.dc = selected;
      if (registry.activated !== selected) {
        registry.activated = selected;
        registry.channels.get(selected).opened();
      }
      return true;
    };
    const deliver = ch.onmessage;
    ch.onmessage = (event) => {
      if (!_ownsPeerConnection(remoteSid, peer, pc) || !registry.channels.has(ch)) return;
      // A reliable message can reach a browser-open lane before its local
      // open callback. Resolve the same authority before checking the lane.
      selectOpen();
      deliver(event);
    };
    ch.onopen = selectOpen;
    ch.onclose = () => {
      if (!_ownsPeerConnection(remoteSid, peer, pc)) return;
      const wasSelected = peer.dc === ch;
      registry.channels.delete(ch);
      // Losing a duplicate is not a peer disconnect. A selected lane may
      // fail over only to an open channel belonging to the same exact PC.
      if (wasSelected && !selectOpen()) handlers.closed();
    };
    if (ch.readyState === 'open') selectOpen();
  };

  const installPeerDataChannelHandlers = (remoteSid, peer) => {
    const pc = peer.pc;
    pc.ondatachannel = (e) => {
      if (!_ownsPeerConnection(remoteSid, peer, pc)) return;
      if (e.channel.label === 'lockstep') {
        _adoptLockstepChannel(remoteSid, peer, pc, e.channel);
      } else if (e.channel.label === 'sync-state') {
        peer.syncDc = e.channel;
        setupSyncDataChannel(remoteSid, peer.syncDc);
      } else if (e.channel.label === 'rollback-input') {
        if (peer.rbDc)
          try {
            peer.rbDc.onclose = null;
            peer.rbDc.close();
          } catch (_) {}
        peer.rbDc = e.channel;
        peer.rbDcUnreliable = false;
        setupRollbackInputDataChannel(remoteSid, peer.rbDc);
      } else if (_onExtraDataChannel) {
        _onExtraDataChannel(remoteSid, e.channel);
      }
    };
  };

  const createOutgoingPeerChannels = (remoteSid, peer) => {
    const pc = peer.pc;
    _adoptLockstepChannel(remoteSid, peer, pc, pc.createDataChannel('lockstep', { ordered: true }));
    peer.syncDc = pc.createDataChannel('sync-state', { ordered: true, priority: 'very-low' });
    setupSyncDataChannel(remoteSid, peer.syncDc);
    // P2: unordered input channel — always created, only used when the
    // host selects unreliable or dual input delivery.
    peer.rbDc = pc.createDataChannel('rollback-input', { ordered: false, maxRetransmits: 0 });
    peer.rbDcUnreliable = false;
    setupRollbackInputDataChannel(remoteSid, peer.rbDc);
    installPeerDataChannelHandlers(remoteSid, peer);
  };

  const armStartupConnectWatchdog = (remoteSid) => {
    const peer = _peers[remoteSid];
    // Armed until the match runs on a page in the start: a player that has
    // not answered by then is still waited for, game sequence or not
    // (specs/start_group.qnt). A late joiner keeps the old bound, its game
    // sequence: its connections are not a start group, and retrying one that
    // is merely slow to open, then giving it up, left it without its state.
    if (!peer || !peer.isInitiator || !_inStartupConnect()) return;
    if (peer.dc?.readyState === 'open') return;
    clearStartupConnectWatchdog(peer);
    peer._startupConnectTimer = setTimeout(() => {
      retryStartupConnection(remoteSid);
    }, STARTUP_CONNECT_TIMEOUT_MS);
  };

  const retryStartupConnection = async (remoteSid) => {
    const peer = _peers[remoteSid];
    if (!peer || _peers[remoteSid] !== peer) return;
    if (!peer.isInitiator || !_inStartupConnect()) return;
    if (peer.dc?.readyState === 'open') return;

    const nextAttempt = (peer._startupConnectAttempt || 1) + 1;
    if (nextAttempt > STARTUP_CONNECT_MAX_ATTEMPTS) {
      clearStartupConnectWatchdog(peer);
      _syncLog(
        `startup connect failed sid=${remoteSid} slot=${peer.slot} ` +
          `attempts=${STARTUP_CONNECT_MAX_ATTEMPTS} pc=${peer.pc?.connectionState ?? 'none'} ` +
          `dc=${peer.dc?.readyState ?? 'none'}`,
      );
      KNEvent('webrtc-fail', 'Startup WebRTC connection stalled', {
        slot: peer.slot,
        remoteSid,
        state: peer.pc?.connectionState ?? 'none',
        dc: peer.dc?.readyState ?? 'none',
      });
      // A spectator: no start waits for one, so there is nobody to leave out
      // and nothing to say about it on this page.
      if (!_isValidPlayerSlot(peer.slot)) {
        _syncLog(`startup connect to spectator ${remoteSid} gave up`);
        return;
      }
      // The host starts without that player, who can join late. A guest
      // never leaves anyone out itself: it tells the host it cannot reach
      // that player (`unreachable:<slot>`), and the host, which may reach
      // both, decides who plays (specs/start_group.qnt, reportApart). The
      // guest waits for the host's word (`left-out:`).
      if (!_leaveOutOfStart(remoteSid, 'startup connect gave up')) {
        if (_playerSlot !== 0) _reportUnreachable(peer.slot);
        setStatus('Peer connection stalled — waiting for the host');
      }
      return;
    }

    clearStartupConnectWatchdog(peer);
    peer._startupConnectAttempt = nextAttempt;
    peer.ready = false;
    peer.emuReady = false;
    peer.startupReconnecting = true;
    _syncLog(
      `startup connect retry sid=${remoteSid} slot=${peer.slot} ` +
        `attempt=${nextAttempt}/${STARTUP_CONNECT_MAX_ATTEMPTS} ` +
        `pc=${peer.pc?.connectionState ?? 'none'} dc=${peer.dc?.readyState ?? 'none'}`,
    );
    setStatus(`Peer connection stalled — retrying (${nextAttempt}/${STARTUP_CONNECT_MAX_ATTEMPTS})...`);

    const peerGuard = (p) => _peers[remoteSid] === p;
    KNShared.resetPeerConnection(peer, _getIceServers(), remoteSid, _signalSocket, peerGuard);
    attachConnectionStateHandler(remoteSid, peer, { label: 'startup retry peer' });
    createOutgoingPeerChannels(remoteSid, peer);

    try {
      await sendOffer(remoteSid, { reconnect: true, startup: true });
    } catch (err) {
      _syncLog(`startup reconnect offer failed sid=${remoteSid}: ${err?.message || err}`);
      armStartupConnectWatchdog(remoteSid);
    }
  };

  const clearPeerReconnectTimers = (peer) => {
    if (!peer) return;
    if (peer._reconnectAttemptTimer) {
      clearTimeout(peer._reconnectAttemptTimer);
      peer._reconnectAttemptTimer = null;
    }
    if (peer._reconnectRetryDelayTimer) {
      clearTimeout(peer._reconnectRetryDelayTimer);
      peer._reconnectRetryDelayTimer = null;
    }
    if (peer._reconnectTimeout) {
      clearTimeout(peer._reconnectTimeout);
      peer._reconnectTimeout = null;
    }
    if (peer._disconnectTimer) {
      clearTimeout(peer._disconnectTimer);
      peer._disconnectTimer = null;
    }
  };

  // Shared connectionState handler across createPeer, retryStartupConnection,
  // attemptReconnect, and onWebRTCSignal (reconnect answerer) so post-reconnect
  // PCs retain full disconnect/failure recovery for the rest of the match.
  const attachConnectionStateHandler = (
    remoteSid,
    peer,
    { label = 'peer', attempt = null, onReconnectFailed = null } = {},
  ) => {
    const pc = peer.pc;
    const suffix = attempt !== null ? ` (attempt ${attempt})` : '';
    pc.onconnectionstatechange = () => {
      if (peer.pc !== pc) return;
      const s = pc.connectionState;
      _syncLog(`${label} ${remoteSid} connection-state: ${s}${suffix}`);
      if (s === 'connecting') setStatus('Connecting to players...');
      if (s === 'connected' || s === 'closed') {
        if (peer._reconnectAttemptTimer) {
          clearTimeout(peer._reconnectAttemptTimer);
          peer._reconnectAttemptTimer = null;
        }
      }
      if (s === 'connected') {
        if (peer._disconnectTimer) {
          clearTimeout(peer._disconnectTimer);
          peer._disconnectTimer = null;
          _syncLog(`peer ${remoteSid} reconnected (ICE recovery)`);
          setStatus('Connected -- game on!');
          _startTime = performance.now();
          _consecutiveResyncs = 0;
          _syncCheckInterval = _syncBaseInterval;
        }
      }
      if (s === 'failed') {
        if (peer._reconnectAttemptTimer) {
          clearTimeout(peer._reconnectAttemptTimer);
          peer._reconnectAttemptTimer = null;
        }
        if (peer._disconnectTimer) {
          clearTimeout(peer._disconnectTimer);
          peer._disconnectTimer = null;
        }
        if (_peers[remoteSid] !== peer) return;
        if (_inStartupConnect() && peer.isInitiator) {
          _syncLog(`startup peer ${remoteSid} failed before the match runs — retrying`);
          retryStartupConnection(remoteSid);
          return;
        }
        if (peer.reconnecting && onReconnectFailed) {
          _syncLog(`reconnect PC failed for ${remoteSid}${suffix}`);
          onReconnectFailed();
          return;
        }
        _syncLog(`WEBRTC-FAILED slot=${peer.slot} sid=${remoteSid} — PeerConnection terminal failure`);
        KNEvent('webrtc-fail', 'Peer connection failed', { slot: peer.slot, remoteSid });
        handlePeerDisconnect(remoteSid);
      }
      if (s === 'disconnected') {
        if (_peers[remoteSid] !== peer) return;
        if (!peer._disconnectTimer) {
          setStatus('Connection unstable — standing by...');
          peer._disconnectTimer = setTimeout(() => {
            peer._disconnectTimer = null;
            if (_peers[remoteSid] !== peer || peer.pc !== pc) return;
            const currentState = pc.connectionState;
            if (currentState === 'disconnected' || currentState === 'failed') {
              _syncLog(`peer ${remoteSid} disconnect grace expired (was ${currentState})`);
              handlePeerDisconnect(remoteSid);
            }
          }, 3000); // 3s grace — allow ICE recovery on WiFi blips
        }
      }
    };
  };

  const createPeer = (remoteSid, remoteSlot, isInitiator) => {
    const peerGuard = (p) => _peers[remoteSid] === p;
    const peer = KNShared.createBasePeer(_getIceServers(), remoteSid, _signalSocket, peerGuard);
    peer.slot = remoteSlot;
    peer.ready = false;
    peer.emuReady = false;
    peer.rttSamples = [];
    peer.isInitiator = !!isInitiator;
    peer.startupReconnecting = false;
    peer._startupConnectAttempt = isInitiator ? 1 : 0;
    peer.rbTransport = null;

    attachConnectionStateHandler(remoteSid, peer, { label: 'peer' });

    // Spectators: listen for incoming video tracks from host
    if (_isSpectator || (remoteSlot === 0 && _playerSlot === null)) {
      peer.pc.ontrack = (event) => {
        _syncLog(`received track: ${event.track.kind}`);
        showSpectatorVideo(event, peer);
      };
    }

    // Whose connection this is, when the roster already says (a connection
    // recreated by mesh heal or a late-join reconnect gets no roster update).
    const knownIdentity = _knownPlayers[remoteSid]?.persistentId;
    if (knownIdentity) peer.persistentId = knownIdentity;
    _peers[remoteSid] = peer;
    KNState.peers = _peers;

    if (isInitiator) {
      createOutgoingPeerChannels(remoteSid, peer);
    } else {
      installPeerDataChannelHandlers(remoteSid, peer);
    }
    return peer;
  };

  async function sendOffer(remoteSid, { reconnect = false, startup = false } = {}) {
    const peer = _peers[remoteSid];
    if (!peer) {
      _syncLog(`sendOffer: no peer for ${remoteSid}, skipping`);
      return;
    }
    const attemptId = _nextAttemptId(peer.slot, remoteSid);
    _syncLog(
      `sendOffer: sending to ${remoteSid} (slot ${peer.slot})` +
        `${reconnect ? ' [reconnect]' : ''}${startup ? ' [startup]' : ''} attempt=${attemptId.page}#${attemptId.attempt}`,
    );
    peer.pc._knAttempt = attemptId;
    const offer = await peer.pc.createOffer();
    await peer.pc.setLocalDescription(offer);
    _signalSocket.emit('webrtc-signal', {
      target: remoteSid,
      offer,
      reconnect,
      startupReconnect: startup,
      attemptId,
    });
    armStartupConnectWatchdog(remoteSid);
  }

  async function onWebRTCSignal(data) {
    if (!data) return;
    const senderSid = data.sender;
    if (!senderSid) return;
    let key = _peerKey(senderSid);
    const sigType = data.offer ? 'offer' : data.answer ? 'answer' : data.candidate ? 'candidate' : 'other';
    const signalAttempt = _readAttemptId(data.attemptId);
    _syncLog(
      `onWebRTCSignal: ${sigType} from ${senderSid}${key !== senderSid ? ` (peer ${key})` : ''}, ` +
        `hasPeer=${!!_peers[key]}, knownPlayer=${!!_knownPlayers[key]}, ` +
        `attempt=${signalAttempt ? `${signalAttempt.page}#${signalAttempt.attempt}` : 'none'}`,
    );

    // A fresh offer from a player whose connection was kept across their
    // Socket.IO reconnect means their page reloaded: that connection is a
    // leftover. Drop it, then let the roster set them up as a new peer.
    const signalUnderEarlierId = key !== senderSid;
    const { signalDisposition } = window.KNCore;
    const reconnect = !!data.reconnect;
    let disposition = signalDisposition(sigType === 'offer', reconnect, signalUnderEarlierId, !!_peers[key]);
    if (disposition === 'replaceKept') {
      _syncLog(`onWebRTCSignal: fresh offer from ${senderSid} — dropping kept connection ${key}`);
      _evictPeer(key, 'replaced-by-new-page');
      if (_lastUsersUpdated) onUsersUpdated(_lastUsersUpdated);
      key = _peerKey(senderSid);
      disposition = signalDisposition(true, reconnect, false, !!_peers[key]);
    }

    if (disposition === 'create') {
      const known = _knownPlayers[key];
      _syncLog(`onWebRTCSignal: on-demand createPeer for ${key}, slot=${known?.slot ?? 'null'}`);
      createPeer(key, known ? known.slot : null, false);
      disposition = signalDisposition(true, reconnect, false, !!_peers[key]);
    }

    let peer = _peers[key];
    if (!peer) {
      _syncLog(`onWebRTCSignal: no peer for ${key}, dropping ${sigType}`);
      return;
    }

    // H15: Enforce attemptId so stale offers/answers/candidates from superseded
    // reconnect attempts cannot corrupt the active PeerConnection.
    if (sigType !== 'other') {
      const heldAttempt = peer.pc?._knAttempt ?? null;
      const ok = _signalApplies(sigType, {
        awaitingAnswer: peer.pc?.signalingState === 'have-local-offer',
        held: heldAttempt,
        incoming: signalAttempt,
      });
      if (!ok) {
        if (sigType !== 'candidate') {
          _syncLog(
            `onWebRTCSignal: dropped stale ${sigType} from ${senderSid} ` +
              `(incoming=${signalAttempt ? `${signalAttempt.page}#${signalAttempt.attempt}` : 'none'} ` +
              `held=${heldAttempt ? `${heldAttempt.page}#${heldAttempt.attempt}` : 'none'} ` +
              `state=${peer.pc?.signalingState ?? 'none'})`,
          );
        }
        return;
      }
    }

    const gameplayReply =
      _phase === PHASE_RUNNING &&
      !_isSpectator &&
      _isValidPlayerSlot(peer.slot) &&
      (sigType === 'answer' || sigType === 'candidate');
    let ownsAnswer;
    try {
      if (data.offer) {
        // Reconnect: if peer exists and reconnect flag set, replace old PC
        if (disposition === 'reset') {
          const existingPeer = _peers[key];
          const startupReconnect = !!data.startupReconnect || _phase < PHASE_GAME_STARTED;
          _syncLog(`received ${startupReconnect ? 'startup ' : ''}reconnect offer from ${senderSid}`);
          // Mark gameplay reconnects so the DC open handler triggers resync.
          // Startup retries have no game state yet, so they should only
          // restart the WebRTC handshake and then continue normal boot.
          if (!startupReconnect && _phase === PHASE_RUNNING && !_isSpectator && _isValidPlayerSlot(existingPeer.slot)) {
            // A replacement offer can arrive before this page observes its own channel loss.
            if (!existingPeer.reconnecting || !Number.isFinite(existingPeer.reconnectStart)) {
              existingPeer.reconnectStart = Date.now();
            }
            _armPeerReconnectTimeout(key, existingPeer);
          }
          existingPeer.reconnecting = !startupReconnect;
          existingPeer.startupReconnecting = startupReconnect;

          if (existingPeer._reconnectAttemptTimer) {
            clearTimeout(existingPeer._reconnectAttemptTimer);
            existingPeer._reconnectAttemptTimer = null;
          }
          const peerGuard = (p) => _peers[key] === p;
          KNShared.resetPeerConnection(existingPeer, _getIceServers(), key, _signalSocket, peerGuard);
          existingPeer.ready = false;
          existingPeer.emuReady = false;

          const reconnectPc = existingPeer.pc;
          if (!startupReconnect && _phase === PHASE_RUNNING) {
            ownsAnswer = () =>
              _phase === PHASE_RUNNING &&
              _ownsPeerConnection(key, existingPeer, reconnectPc) &&
              reconnectPc._knAttempt === signalAttempt;
          }
          // Timeout: if reconnect doesn't reach 'connected' within 10s, close stale PC
          existingPeer._reconnectAttemptTimer = setTimeout(() => {
            existingPeer._reconnectAttemptTimer = null;
            if (_peers[key] !== existingPeer || existingPeer.pc !== reconnectPc) return;
            const state = reconnectPc.connectionState;
            if (state !== 'connected') {
              _syncLog(`reconnect timeout (state=${state}) — closing stale PC for ${senderSid}`);
              try {
                reconnectPc.close();
              } catch (_) {}
            }
          }, 10000);
          attachConnectionStateHandler(key, existingPeer, { label: 'reconnect peer' });
          installPeerDataChannelHandlers(key, existingPeer);

          peer = existingPeer;
        }

        // The host is still trying: this page's deadline on it runs from here.
        if (peer.slot === 0) _armHostAnswerDeadline(STARTUP_HOST_AFTER_OFFER_MS, "the host's latest offer");
        // The connection now belongs to this offer's attempt (none from an old page).
        peer.pc._knAttempt = signalAttempt;
        if (_isSpectator && _config?.roomIceServers) {
          // Answering starts ICE gathering. A relay-only watcher cannot gather
          // any local candidates if the room's TURN credentials are not here yet.
          const config = _config;
          const pc = peer.pc;
          const socketId = socket.id;
          const iceServers = await config.roomIceServers();
          if (
            _config !== config ||
            !_isSpectator ||
            socket.id !== socketId ||
            _peers[key] !== peer ||
            peer.pc !== pc ||
            pc._knAttempt !== signalAttempt
          ) {
            return;
          }
          if (!KNShared.configureSpectatorRelay(pc, iceServers)) {
            config.onSpectatorRelayUnavailable?.();
            return;
          }
        }
        await peer.pc.setRemoteDescription(new RTCSessionDescription(data.offer));
        if (ownsAnswer && !ownsAnswer()) return;
        await KNShared.drainCandidates(peer);
        if (ownsAnswer && !ownsAnswer()) return;
        await KNShared.createAndSendAnswer(peer.pc, _signalSocket, key, peer.pc._knAttempt, ownsAnswer);
      } else if (data.answer) {
        const pc = peer.pc;
        if (gameplayReply) {
          const held = pc._knAttempt;
          ownsAnswer = () => _phase === PHASE_RUNNING && _ownsPeerConnection(key, peer, pc) && pc._knAttempt === held;
        }
        await pc.setRemoteDescription(new RTCSessionDescription(data.answer));
        if (ownsAnswer && !ownsAnswer()) return;
        if (_peers[key] === peer && peer.pc === pc) peer._spectatorOffer?.cancel();
        await KNShared.drainCandidates(peer);
      } else if (data.candidate) {
        await KNShared.addBufferedCandidate(peer, data.candidate);
      }
    } catch (err) {
      if (ownsAnswer && !ownsAnswer()) return;
      _syncLog(`WebRTC signal error: ${err.message || err}`);
      setStatus(`WebRTC error: ${err.message || err}`);
    }
  }

  // -- Data channel ----------------------------------------------------------

  // Process a binary input packet from any DC (lockstep or rollback-input).
  // Shared by setupDataChannel (reliable DC) and setupRollbackInputDataChannel
  // (unordered DC, used when host broadcasts rb-transport:unreliable).
  const _processInputPacket = (remoteSid, peer, data, channel = null) => {
    if (peer.slot === null || peer.slot === undefined) return false; // spectators don't send input
    if (_isPeerPendingLateJoin(remoteSid, peer)) {
      if (!peer._pendingLateJoinInputDroppedLogged) {
        peer._pendingLateJoinInputDroppedLogged = true;
        _syncLog(`dropping input from pending late-join peer slot=${peer.slot} sid=${remoteSid}`);
      }
      return false;
    }
    const decoded = KNShared.decodeInput(data);
    const recvFrame = decoded.frame;
    const author = _hostInputAuthor(remoteSid, peer);
    const admissionFloor = _admissionInputFloor(peer.slot);
    if (admissionFloor > 0 && recvFrame < admissionFloor) return false;
    // Bounds-check the remote frame number. A malicious peer could send
    // frame=-999 or frame=_frameNum+1e6 to poison the rollback ring buffer
    // or trigger massive memory churn in the input maps. Legitimate frames
    // sit in roughly [_frameNum - 240, _frameNum + DELAY_FRAMES + 60].
    // Reject anything wildly outside that range; INPUT-LATE handles the
    // soft-stale case below.
    // While a catch-up runs, the frame counter is behind the frame the
    // guest is going back to, and the peers' inputs are for that one.
    const recvBound = Math.max(_frameNum, _catchUpTo);
    const pastBound = _frameNum - INPUT_PAST_WINDOW_FRAMES;
    const futureBound = recvBound + DELAY_FRAMES + INPUT_FUTURE_MARGIN_FRAMES;
    if (!Number.isFinite(recvFrame) || recvFrame < 0 || recvFrame < pastBound || recvFrame > futureBound) {
      const oor = (_inputOorLog[peer.slot] ??= { at: -Infinity, dropped: 0 });
      oor.dropped++;
      const oorNow = performance.now();
      if (oorNow - oor.at >= INPUT_OOR_LOG_EVERY_MS) {
        _syncLog(
          `INPUT-OOR slot=${peer.slot} recvF=${recvFrame} myF=${_frameNum} delay=${DELAY_FRAMES} dropped=${oor.dropped}`,
        );
        oor.at = oorNow;
        oor.dropped = 0;
      }
      // Too far ahead: the peer has made it and will not send it again on
      // its own. When this page catches up to it, it asks
      // (_askForMissingInputs).
      if (Number.isFinite(recvFrame) && recvFrame > _frameNum) {
        _inputDroppedAheadUpTo[peer.slot] = Math.max(_inputDroppedAheadUpTo[peer.slot] ?? -1, recvFrame);
      }
      return false;
    }
    if (recvFrame < _checkpointFloor || _checkpoint?.blocksInput) return;
    const recvInput = { buttons: decoded.buttons, lx: decoded.lx, ly: decoded.ly, cx: decoded.cx, cy: decoded.cy };
    if (_checkpoint && _peers[remoteSid] === peer)
      _checkpoint.witness(peer.slot, _currentSid(remoteSid), recvFrame, _ownerTuple(recvInput));
    // Track peer's ack — highest frame they've received from us
    if (decoded.ackFrame >= 0) {
      peer.lastAckFromPeer = Math.max(peer.lastAckFromPeer ?? -1, decoded.ackFrame);
    }
    const prevHighest = peer.lastFrameFromPeer ?? -1;
    peer.lastFrameFromPeer = Math.max(prevHighest, recvFrame);
    // DC health: track when peer's delivered frame last advanced
    if (peer.lastFrameFromPeer > prevHighest) {
      peer.lastAckAdvanceTime = performance.now();
    }
    if (!_remoteInputs[peer.slot]) _remoteInputs[peer.slot] = {};
    const currentApply = _frameNum - DELAY_FRAMES;
    if (_phase === PHASE_RUNNING && recvFrame < currentApply) {
      const now = performance.now();
      if (!_inputLateLogTime[peer.slot] || now - _inputLateLogTime[peer.slot] >= 1000) {
        _inputLateLogTime[peer.slot] = now;
        _syncLog(
          `INPUT-LATE slot=${peer.slot} recvF=${recvFrame} applyF=${currentApply} behind=${currentApply - recvFrame}`,
        );
      }
    }
    const existingHeaderInput = _remoteInputs[peer.slot][recvFrame];
    // A neutral placeholder can exist only in JS (future late-join frames
    // are deliberately skipped by native backfill). Its first real input,
    // even neutral, must reach C before equality-based duplicate filtering.
    const headerPlaceholder = existingHeaderInput === KNShared.ZERO_INPUT;
    const headerDuplicate =
      existingHeaderInput !== undefined && !headerPlaceholder && _inputEq(existingHeaderInput, recvInput);
    const headerWasSeeded = _consumeLateJoinSeededInput(peer.slot, recvFrame);
    _remoteInputs[peer.slot][recvFrame] = recvInput;
    // Synthetic fills, owner-proof replay and a replaced channel cannot vouch for P1.
    if (
      peer.slot === 0 &&
      channel &&
      _peers[remoteSid] === peer &&
      channel._knPc === peer.pc &&
      (channel === peer.dc || channel === peer.rbDc)
    ) {
      const heard = _hostInputHeard.get(peer.pc);
      if (!heard || recvFrame > heard.tag || existingHeaderInput === undefined || headerPlaceholder)
        _hostInputHeard.set(peer.pc, { at: performance.now(), tag: Math.max(recvFrame, heard?.tag ?? -1) });
    }
    // An input this page did not hold restarts the peer-stale clock, below
    // the peer's highest frame too: a peer catching up re-sends the frames
    // it runs again, and is live. A resend of a frame already held does not:
    // a peer stuck on one frame still goes stale (specs/tick_deadlines.qnt,
    // peer_staleness).
    if (existingHeaderInput === undefined && _peerLastAdvanceTime[peer.slot] !== undefined) {
      _peerLastAdvanceTime[peer.slot] = performance.now();
    }
    if (!_lastKnownInput[peer.slot] || recvFrame >= (_lastKnownInput[peer.slot].frame ?? -1)) {
      _lastKnownInput[peer.slot] = { ...recvInput, frame: recvFrame };
    }

    // P2 redundancy: queue piggy-backed prior frames ONLY if we don't
    // already have a real input for that frame. Without this guard, every
    // packet carrying 8 frames of history queues 8 kn_feed_input calls —
    // and for frames we already have, each call re-triggers the
    // misprediction comparison against a stale ring entry, causing the
    // cascading rollbacks we observed in the 2026-04-07 field test.
    //
    // A redundant entry is only useful when the original packet for that
    // frame was lost (unreliable DC) or hasn't arrived yet (out of order).
    // Otherwise it's redundant in the wasted-work sense, not the
    // error-correction sense.
    if (decoded.redundant && decoded.redundant.length > 0) {
      for (const r of decoded.redundant) {
        if (
          !Number.isFinite(r.frame) ||
          r.frame < 0 ||
          r.frame < admissionFloor ||
          r.frame < pastBound ||
          r.frame > futureBound ||
          r.frame >= recvFrame
        ) {
          continue;
        }
        const existingRedundantInput = _remoteInputs[peer.slot][r.frame];
        const redundantWasSeeded = _consumeLateJoinSeededInput(peer.slot, r.frame);
        // Already have real input for this frame? Skip — just a dup.
        const redundantPlaceholder = existingRedundantInput === KNShared.ZERO_INPUT;
        if (existingRedundantInput !== undefined && !redundantWasSeeded && !redundantPlaceholder) {
          _rbTransportDupsRecv++;
          continue;
        }
        if (r.frame < _checkpointFloor) continue;
        const redundantInput = {
          buttons: r.buttons,
          lx: r.lx,
          ly: r.ly,
          cx: r.cx,
          cy: r.cy,
        };
        if (_checkpoint && _peers[remoteSid] === peer)
          _checkpoint.witness(peer.slot, _currentSid(remoteSid), r.frame, _ownerTuple(redundantInput));
        _remoteInputs[peer.slot][r.frame] = redundantInput;
        _auditRecordRemote(peer.slot, r.frame, redundantInput);
        if (
          _useCRollback &&
          (!existingRedundantInput || redundantPlaceholder || !_inputEq(existingRedundantInput, redundantInput))
        ) {
          _pendingCInputs.push({
            slot: peer.slot,
            author,
            frame: r.frame,
            buttons: r.buttons,
            lx: r.lx,
            ly: r.ly,
            cx: r.cx,
            cy: r.cy,
          });
        }
      }
    }

    if (!headerDuplicate || headerWasSeeded) _auditRecordRemote(peer.slot, recvFrame, recvInput);

    // Queue for C-level rollback engine — drained at tick boundary
    if (_useCRollback && (!headerDuplicate || (headerWasSeeded && !_inputEq(existingHeaderInput, recvInput)))) {
      _pendingCInputs.push({
        slot: peer.slot,
        author,
        frame: recvFrame,
        buttons: recvInput.buttons,
        lx: recvInput.lx,
        ly: recvInput.ly,
        cx: recvInput.cx,
        cy: recvInput.cy,
      });
    } else if (headerDuplicate) {
      _rbTransportDupsRecv++;
    }
    if (!_peerInputStarted[peer.slot]) {
      _peerInputStarted[peer.slot] = true;
      _syncLog(`INPUT-FIRST slot=${peer.slot} f=${recvFrame} myF=${_frameNum}`);
    }
    if (recvFrame > _lastRemoteFrame) _lastRemoteFrame = recvFrame;
    if (!_lastRemoteFramePerSlot[peer.slot] || recvFrame > _lastRemoteFramePerSlot[peer.slot]) {
      _lastRemoteFramePerSlot[peer.slot] = recvFrame;
      _peerLastAdvanceTime[peer.slot] = performance.now();
      if (_peerPhantom[peer.slot]) {
        _syncLog(`PEER-RECOVERED slot=${peer.slot} f=${recvFrame} — resuming normal pacing`);
        _peerPhantom[peer.slot] = false;
        _forgetHolePushes(peer.slot);
        window.dispatchEvent(
          new CustomEvent('kn-peer-recovered', { detail: { slot: peer.slot, matchId: _config?.matchId } }),
        );
        // What this page does now is web/src/recovery-resync.ts (proved;
        // specs/recovery_bystander.qnt, recovery_bystander_fixed): the host
        // resyncs every guest; a guest asks the host for a resync.
        const recoveryStep = window.KNCore.recoveryResync.recoveryStep(
          _playerSlot === 0,
          peer.slot === 0,
          _syncEnabled,
          _resyncRequestInFlight,
        );
        if (recoveryStep === 'ask-at') {
          _lastResyncTime = 0;
          _resyncRequestInFlight = false;
          _consecutiveResyncs = 0;
          const _recoveryTarget = _frameNum + SYNC_COORD_DELTA;
          const peerDc = _peers[remoteSid]?.dc;
          if (peerDc?.readyState === 'open') {
            _armSyncTarget(_recoveryTarget);
            const _recoveryRequestId = _beginResyncRequest(_recoveryTarget);
            try {
              _sendResyncRequest(peerDc, _recoveryRequestId, `sync-request-full-at:${_recoveryTarget}`);
              _syncLog(`peer-recovery resync: sent sync-request-full-at:${_recoveryTarget}`);
            } catch (e) {
              _syncLog(`peer-recovery resync send failed: ${e}`);
              _resyncRequestInFlight = false;
              _clearSyncTarget();
              _requestSocketFullResync('peer-recovery');
            }
          } else {
            _syncLog(`peer-recovery resync: peer DC not open — falling back to socket full resync`);
            _requestSocketFullResync('peer-recovery');
          }
        } else if (recoveryStep === 'resync-guests') {
          if (_hostReconnectBlocksNativeCapture()) {
            _deferredPhantomRecovery.set(remoteSid, {
              peer,
              epoch: _syncQueueEpoch,
              gen: _syncQueueGen[remoteSid] || 0,
            });
            _armHostReconnectClock();
          } else _scheduleRecoveredHostGuest(remoteSid, peer);
        } else if (recoveryStep === 'ask') {
          // Another guest, which this page held as a phantom: it ran that
          // guest's frames on its own predictions, and an input of it lost
          // meanwhile is behind this page's window by now, never asked for
          // again and never compared. Only the host's state brings it back.
          // On the channel to the host, or over the socket when that channel
          // is not open or the send fails, as an owed resync asked again is:
          // the phantom flag is cleared, so nothing would ask later.
          const hostDc = Object.values(_peers).find((p) => p.slot === 0)?.dc;
          let asked = false;
          if (hostDc?.readyState === 'open') {
            const requestId = _beginResyncRequest();
            try {
              _sendResyncRequest(hostDc, requestId, 'sync-request-full');
              asked = true;
              _syncLog(`peer-recovery resync: slot=${peer.slot} heard again; asked the host for its state`);
            } catch (e) {
              _resyncRequestInFlight = false;
              _syncLog(`peer-recovery resync send failed: ${e}`);
            }
          }
          if (!asked && _requestSocketFullResync('peer-recovery')) {
            _syncLog(`peer-recovery resync: slot=${peer.slot} heard again; asked the host over the socket`);
          }
        }
      }
    }
    return true;
  };

  // Unordered input DC for rollback mode — set up alongside the lockstep DC.
  // Receiving is identical to lockstep binary input; sending is gated by
  // the host's unreliable or dual input policy.
  const setupRollbackInputDataChannel = (remoteSid, ch) => {
    ch._knPc = _peers[remoteSid]?.pc;
    ch.binaryType = 'arraybuffer';
    const onOpen = () => {
      // T4: log the ACTUAL negotiated DC properties, not what we asked for.
      // Some browsers ignore init options and silently give us ordered/reliable.
      // If the mismatch matters (we're in unreliable mode but got reliable),
      // log TRANSPORT-MISMATCH so the session log captures the fallback.
      const peer = _peers[remoteSid];
      const ordered = ch.ordered;
      const maxRetransmits = ch.maxRetransmits;
      if (peer && peer.rbDc === ch) {
        peer.rbDcUnreliable = ordered === false && maxRetransmits === 0;
      }
      _syncLog(`rb-input DC open sid=${remoteSid} ordered=${ordered} maxRetransmits=${maxRetransmits}`);
      if (_rbTransport !== 'reliable' && (ordered !== false || maxRetransmits !== 0)) {
        _syncLog(
          `TRANSPORT-MISMATCH sid=${remoteSid} requested=${_rbTransport} actual=ordered:${ordered},maxRetrans:${maxRetransmits} — inputs will fall back to reliable DC`,
        );
      }
    };
    ch.onopen = onOpen;
    if (ch.readyState === 'open') onOpen();
    ch.onclose = () => {
      const peer = _peers[remoteSid];
      if (peer && peer.rbDc === ch) {
        resetPeerRollbackTransport(peer, remoteSid, 'rb-dc-close');
        if (_effectivePeerTransport(peer) === 'unreliable') {
          _syncLog(`DC-FALLBACK reason=rb-dc-close sid=${remoteSid} — peer inputs now via primary channel`);
          _switchPeerInputsToReliable(remoteSid, peer, 'rb-dc-close');
        }
      }
      _syncLog(`rb-input DC closed sid=${remoteSid}`);
    };
    ch.onerror = () => {};
    ch.onmessage = (e) => {
      const peer = _peers[remoteSid];
      if (!peer || peer.pc !== ch._knPc || (_reconnectProofStatus(remoteSid) === true && peer.rbDc !== ch)) return;
      if (
        e.data instanceof ArrayBuffer &&
        e.data.byteLength >= 16 &&
        e.data.byteLength <= 256 &&
        e.data.byteLength % 4 === 0
      ) {
        _processInputPacket(remoteSid, peer, e.data, ch);
      }
    };
  };

  const setupDataChannel = (remoteSid, ch) => {
    ch.binaryType = 'arraybuffer';
    // The connection this channel belongs to: its attempt names the channel's open and close.
    ch._knPc = ch._knPc ?? _peers[remoteSid]?.pc ?? null;
    // Host: the number a guest sent ahead of its next request on this
    // channel. It lives and dies with the channel.
    let syncRequestIdNext = 0;
    const inputTimeline = _reconnectInputTimeline();

    const onOpen = () => {
      const peer = _peers[remoteSid];
      if (!peer) return;
      // Roster preludes belong to the selected ordered channel. A replacement
      // can publish at the same frame without that channel's mask or cuts.
      if (peer.slot === 0) {
        _maskAnnouncedFrame = -1;
        _heardRosterCuts.clear();
      }
      const known = _knownPlayers[remoteSid];
      const peerName = known ? known.playerName : `P${(peer.slot ?? 0) + 1}`;
      _syncLog(`DC open with ${remoteSid} slot: ${peer.slot} ${peerName}`);
      setStatus(`Connected to ${peerName}`);
      peer.ready = true;
      clearStartupConnectWatchdog(peer);
      peer._startupConnectAttempt = 0;
      _noteStartStep(peer.slot);
      if (peer.startupReconnecting) {
        peer.startupReconnecting = false;
        _syncLog(`startup reconnect complete sid=${remoteSid} slot=${peer.slot}`);
      }
      // P0-1 funnel: fire webrtc_connected the first time this peer's DC opens.
      // Subsequent reopens (reconnects) don't re-emit.
      if (!peer._funnelConnectedSent) {
        peer._funnelConnectedSent = true;
        KNEvent('webrtc_connected', '', { remote_slot: peer.slot ?? -1 });
      }
      ch.send('ready');

      // A late joiner is not loaded as far as the start is concerned: it says
      // what it is instead, and sends emu-ready only if the host admits it.
      if (_isWaitingAsLateJoiner()) ch.send('late-joiner');
      else if (_phase >= PHASE_EMU_READY) ch.send('emu-ready');

      // Both sides measure RTT for auto delay
      startRttMeasurement(peer);

      // The other arrival order: a spectator opens its channel during play.
      if (_phase === PHASE_RUNNING && _playerSlot === 0 && peer.slot === null) {
        startSpectatorStream();
      }

      // Opening a late joiner's channel is not an in-place reconnect.
      // The host's pending serve remains until the normal admission path.
      const lateJoinDc =
        _phase === PHASE_RUNNING &&
        !_lateJoin &&
        _isValidPlayerSlot(peer.slot) &&
        (_observeLateJoinDcOpen(peer.slot) || _isPeerPendingLateJoin(remoteSid, peer));
      clearPeerReconnectTimers(peer);
      if (lateJoinDc && peer.reconnecting) {
        peer.reconnecting = false;
        _config?.onReconnecting?.(remoteSid, false);
      }
      // If this is a reconnect, clear reconnecting state and resync
      if (peer.reconnecting) {
        peer.reconnecting = false;
        // P0-1 funnel: emit peer_reconnected from the host only (same rationale
        // as peer_left — single authoritative source, slot attributed via meta).
        if (_playerSlot === 0 && peer.slot != null && peer.slot !== undefined) {
          KNEvent('peer_reconnected', '', { peer_slot: peer.slot });
        }
        // Only guests should null their delta base on reconnect.
        // Host needs its delta base to survive peer lifecycle events.
        if (_playerSlot !== 0) {
          _setLastSyncState(null, 'reconnect');
        }
        const rKnown = _knownPlayers[remoteSid];
        const rName = rKnown ? rKnown.playerName : `P${(peer.slot ?? 0) + 1}`;
        setStatus(`${rName} reconnected — resyncing...`);
        _config?.onToast?.(`${rName} reconnected`, 'success', `peer:${peer.slot}`);
        _config?.onReconnecting?.(remoteSid, false);
        _config?.onPeerReconnected?.(remoteSid);
        // Force resync — after disconnect the guest was fabricating inputs,
        // so states are guaranteed to have diverged. Send on the sync-state DC
        // if available (avoids the _syncExpected=0 race on the new DC), fall back
        // to the lockstep DC. Reset resync tracking so cooldowns don't block it.
        // I2: Full per-peer reset on DC reconnect, on every page, the host
        // too. Any inputs in flight when the DC died are gone; keeping them
        // lets the rollback engine read stale values after state resync.
        // The original commit 788add0 cleared only _remoteInputs here, on
        // guests; this covers every per-peer field (phantom, ack state,
        // audit log, fabrication counter, etc.) so the new DC starts from a
        // guaranteed-clean slate. On the host it was skipped: the guest's
        // phantom flag and staleness clock survived the reconnect, so the
        // host kept running without pacing on the guest, and the guest's
        // inputs, older than the host's past window by then, were dropped
        // before they could clear it (the runaway).
        if (peer.slot !== null && peer.slot !== undefined) {
          resetPeerState(peer.slot, 'reconnect', { peer, sid: remoteSid });
          _sendReconnectInputHistory(peer, ch, inputTimeline);
        }
        if (_playerSlot !== 0) {
          _lastResyncTime = 0;
          _consecutiveResyncs = 0;
          _resyncRequestInFlight = false;
          _syncMismatchStreak = 0;
          // Send sync-request-full to the HOST's lockstep DC (only host handles
          // sync requests). `ch` is the DC to the reconnected peer — which may
          // not be the host (e.g. P1 reconnecting to P2).
          //
          // IMMEDIATE sync (no -at: suffix): avoids the coord-sync deadlock
          // where `_frameNum + 15` is unreachable if the local frame counter
          // is stuck (e.g. BOOT-LOCKSTEP stall). Host pushes state at its
          // current frame, guest loads at host's frame. Both resume from a
          // known common point. This is the reconnect path — there is no
          // "in-progress gameplay" to preserve via coordination.
          const hostPeer = Object.values(_peers).find((p) => p.slot === 0);
          const hostDc = hostPeer?.dc;
          if (hostDc?.readyState === 'open') {
            _clearSyncTarget();
            const _reconnectRequestId = _beginResyncRequest();
            try {
              const qualify =
                peer.slot === 0 &&
                _phase === PHASE_RUNNING &&
                _useCRollback &&
                !_isSpectator &&
                !_lateJoin &&
                _activeRoster?.size >= 3 &&
                _activeRoster.has(0) &&
                _activeRoster.has(_playerSlot);
              if (qualify && _reconnectProofStatus(remoteSid) !== false) {
                _startsReconnectAnswerDebt(remoteSid, peer, _reconnectRequestId);
              } else {
                const sent = _sendResyncRequest(hostDc, _reconnectRequestId, 'sync-request-full');
                if (sent) {
                  _syncLog(`reconnect resync: sent sync-request-full request=${_reconnectRequestId}`);
                }
                if (qualify) setStatus('Legacy game recovery is not verified');
              }
            } catch (e) {
              _syncLog(`reconnect resync send failed: ${e}`);
              _resyncRequestInFlight = false;
            }
          } else {
            _syncLog(`reconnect resync: host DC not open, skipping resync request`);
          }
          // Sync-state DC onopen handler preserved for future use
          const syncDc = peer.syncDc;
          if (syncDc) {
            const origOnOpen = syncDc.onopen;
            syncDc.onopen = (ev) => {
              origOnOpen?.call(syncDc, ev);
            };
          }
        } else {
          _consecutiveResyncs = 0;
          _syncCheckInterval = _syncBaseInterval;
        }
      }

      // Host: send current roster to newly connected/reconnected peer.
      // A running late joiner must not receive the old roster before it has
      // loaded state and sent late-join-ready.
      // It carries the frame the roster was broadcast at: the page hearing it
      // files the same input floor and the same controller-mask frame.
      if (_playerSlot === 0 && _activeRoster && !_isPeerPendingLateJoin(remoteSid, peer)) {
        const slots = [..._activeRoster].sort((a, b) => a - b);
        const rosterFrame = _lastBroadcastRosterFrame >= 0 ? _lastBroadcastRosterFrame : _frameNum;
        try {
          if (_maskMatchScheduled && _maskSchedule.active()) {
            for (const cut of _lastRosterCuts) ch.send(cut);
            ch.send(`roster-mask:${rosterFrame}`);
          }
          ch.send(`roster:${rosterFrame}:${slots.join(',')}`);
        } catch (_) {}
      }
      if (_playerSlot === 0 && _pendingLateJoinReadySids.has(remoteSid)) {
        finishLateJoinReady('deferred DC open', remoteSid);
      }
      // Repeat startup on a replacement channel, which may have lost the
      // delay, transport policy and start frame (specs/engine_start.qnt).
      // A late joiner learns them from the host's state.
      if (
        _playerSlot === 0 &&
        _useCRollback &&
        _rbInitFrame >= 0 &&
        peer.slot !== null &&
        peer.slot !== undefined &&
        !_isPeerPendingLateJoin(remoteSid, peer)
      ) {
        try {
          _sendHostStart(ch);
        } catch (_) {}
      }
      // Host: a player whose channel opens before the match runs hears whom
      // the host left out of the start, and stops waiting for them.
      if (_playerSlot === 0 && _phase < PHASE_RUNNING) {
        for (const slot of _leftOutOfStart) {
          try {
            ch.send(`left-out:${slot}`);
          } catch (_) {}
        }
      }
      if (peer.slot === 0) {
        _endHostAnswerDeadline(true);
        _resyncAfterLostHost('host channel open');
      }

      if (_phase < PHASE_GAME_STARTED) startGameSequence();
    };
    const onClose = () => {
      _syncLog(`DC closed with ${remoteSid}`);
      const peer = _peers[remoteSid];
      if (peer?.dc === ch && peer.slot === null && _playerSlot === 0) {
        detachSpectatorMedia(peer);
        if (!Object.values(_peers).some(isWatching)) stopSpectatorCapture();
      }
      handlePeerDisconnect(remoteSid, ch._knPc?._knAttempt);
    };

    ch.onerror = (e) => {
      _syncLog(`DC error: ${remoteSid} ${e}`);
    };

    ch.onmessage = (e) => {
      const peer = _peers[remoteSid];
      if (!_acceptLockstepChannel(peer, ch, _reconnectProofStatus(remoteSid))) return;

      // String messages: one off its schema goes no further.
      if (typeof e.data === 'string') {
        if (!_peerBoundary().peerText('lockstep', e.data)) return;
        if (e.data === 'ready') {
          peer.ready = true;
        }
        if (e.data === 'emu-ready') {
          peer.emuReady = true;
          _noteStartStep(peer.slot);
          checkAllEmuReady();
        }
        // Pause and resume are the host's word alone: no other peer can hold
        // or release this page's game.
        if (e.data === 'late-join-pause' && peer.slot === 0) {
          _holdGuestFramesForLateJoin();
          setStatus('Player joining...');
          _config?.onToast?.('Player joining…', 'info', 'late-join');
          _syncLog(`paused by host for late-join sync at frame ${_frameNum}`);
        }
        if (e.data === 'join-the-start' && peer.slot === 0) handleJoinTheStart();
        if (e.data === 'late-joiner') handlePeerIsLateJoiner(remoteSid, peer);
        if (e.data === 'late-join-resume' && peer.slot === 0) {
          const wasPausedForLateJoin = _clearLateJoinGuestPause();
          _lateJoin = false;
          clearLateJoinReadyRetry();
          _resetPacingAfterLateJoin();
          if (wasPausedForLateJoin) _config?.onToast?.('Player joined', 'success', 'late-join');
          _syncLog(`resumed by host after late-join sync at frame ${_frameNum}`);
        }
        if (e.data === 'late-join-ready' && peer.dc === ch) {
          finishLateJoinReady('DC', remoteSid);
        }
        // A guest cannot reach another guest: the host leaves the one named
        // out of the start (specs/start_group.qnt, reportApart). Only the
        // host decides; the first word of a pair counts.
        if (e.data.startsWith('unreachable:')) {
          const slot = Number(e.data.slice('unreachable:'.length));
          const startGroup = _startGroupPeers();
          const inStart = new Set(startGroup.map(([, p]) => p.slot));
          const named = startGroup.find(([, p]) => p.slot === slot && !p.synthetic);
          const sinceStartMs = Math.max(0, Math.floor(performance.now() - _startedAt));
          const leaves = window.KNCore.startGroup.leavesOutUnreachable(
            _playerSlot === 0 && !_isSpectator,
            _phase >= PHASE_RUNNING,
            peer.slot ?? -1,
            slot,
            inStart.has(peer.slot),
            inStart.has(slot),
            sinceStartMs,
            STARTUP_CONNECT_TIMEOUT_MS * STARTUP_CONNECT_MAX_ATTEMPTS,
          );
          if (leaves && named) {
            _leaveOutOfStart(named[0], `slot ${peer.slot} cannot reach it`, { cannotPlay: true });
          } else {
            _syncLog(`unreachable:${slot} from slot ${peer.slot} not taken (${sinceStartMs}ms into the start)`);
          }
          return;
        }
        // The host left a player out of the start (specs/start_group.qnt):
        // stop waiting for it; it joins late. Only the host's word counts.
        if (e.data.startsWith('left-out:')) {
          const slot = Number(e.data.slice('left-out:'.length));
          const mySlot = _isSpectator ? -1 : (_playerSlot ?? -1);
          // This page itself: it missed the host's load deadline, and joins
          // late (as at its own deadline, armHostAnswerDeadline). Its match
          // may run already: its lockstep-ready crossed the host's cut, and it
          // had the host's own ready. While it has had no input from the
          // host, which sends none to a player it left out, that match is its
          // own: it joins late (specs/start_group.qnt, RUNNING_TAKES_LEFT_OUT).
          const running = _phase >= PHASE_RUNNING;
          if (
            window.KNCore.startGroup.leftOutItself(
              peer.slot ?? -1,
              mySlot,
              running,
              slot,
              _lateJoin,
              !!_peerInputStarted[0],
            )
          ) {
            _syncLog(
              `START-REJOIN-LATE: the host left this page out of the start${running ? ' (its own match ran, with no input from the host)' : ''}: joining late`,
            );
            _config?.onLeftOutOfStart?.();
            return;
          }
          const takes = window.KNCore.startGroup.takesLeftOut(
            peer.slot ?? -1,
            mySlot,
            _phase >= PHASE_RUNNING,
            slot,
            _leftOutOfStart.has(slot),
          );
          if (takes) {
            _leftOutOfStart.add(slot);
            _syncLog(`START-LEFT-OUT slot=${slot} reason=the host left it out`);
            _dropFromStart(slot, 'the host left it out');
            checkAllEmuReady();
            checkAllLockstepReady();
          } else if (peer.slot !== 0) {
            // Only the host decides the start group: another player's word
            // is dropped (as a non-host's rb-transport is).
            _syncLog(`left-out:${slot} from slot ${peer.slot} dropped: only the host's word counts`);
          }
          return;
        }
        // The host's cut of a player the roster that follows removes.
        if (e.data.startsWith('roster-cut:')) {
          if (peer.slot !== 0 || peer.dc !== ch) return;
          const cut = window.KNCore.removedInput.parseRosterCut(e.data);
          if (cut) _heardRosterCuts.set(cut.slot, cut);
          else _syncLog(`ROSTER-CUT malformed, dropped: ${e.data.slice(0, 80)}`);
          return;
        }
        // The host schedules the controller mask of the roster that follows.
        if (e.data.startsWith('roster-mask:')) {
          if (peer.slot !== 0 || peer.dc !== ch) return;
          _maskAnnouncedFrame = parseInt(e.data.slice('roster-mask:'.length), 10);
          return;
        }
        if (e.data.startsWith('roster:')) {
          if (peer.slot !== 0 || peer.dc !== ch) return;
          const parts = e.data.split(':');
          const rosterFrame = parseInt(parts[1], 10);
          const slots = parts[2] ? parts[2].split(',').map(Number) : [];
          // The host's rule for this roster: scheduled only if announced so.
          const maskScheduled = window.KNCore.controllerMask.rosterScheduled(
            _maskMatchScheduled && _maskSchedule.active(),
            _maskAnnouncedFrame,
            rosterFrame,
          );
          _maskAnnouncedFrame = -1;
          if (!maskScheduled) _fallBackToImmediateMasks(`the host's roster f=${rosterFrame} is not scheduled`);
          const heardCuts = new Map(_heardRosterCuts);
          _heardRosterCuts.clear();
          if (!_recordHostInputRoster(rosterFrame, slots)) return;
          const previousRoster = _activeRoster ? new Set(_activeRoster) : null;
          if (previousRoster) {
            // On the scheduled rule the host cut each removed player's input
            // at this roster frame and sent its inputs below it: written into
            // the ring here, they decide every frame, whenever the roster
            // arrived (_cutRemovedInput). On the immediate rule the slot is
            // emptied now, as before.
            const cutMod = window.EJS_emulator?.gameManager?.Module;
            const cutByFrame = maskScheduled && _useCRollback && !!cutMod?._kn_feed_input;
            for (const slot of previousRoster) {
              if (slot === _playerSlot || slots.includes(slot) || !_waitingForHostAdmission(slot)) continue;
              const [sid, departing] = _peerEntryForSlot(slot) || [];
              resetPeerState(slot, 'host roster removed', { peer: departing, sid, keepCoreSlot: cutByFrame });
              if (!cutByFrame || _cutGoverns(slot)) continue;
              const cut = heardCuts.get(slot);
              if (cut && cut.rosterFrame === rosterFrame) {
                _cutRemovedInput(cutMod, slot, cut, 'roster');
              } else {
                // No cut came with the roster (a channel that reopened between
                // them): cut at the same frame on this page's own inputs, and
                // take the host's state for what may differ below it.
                _syncLog(`ROSTER-CUT-MISSING slot=${slot} roster f=${rosterFrame}`);
                _cutRemovedInput(cutMod, slot, _hostRosterCut(cutMod, slot, rosterFrame), 'roster without its cut');
                _cutRerun = null;
                _askHostStateForLateRoster('ROSTER-CUT-MISSING', 'roster cut missing');
              }
            }
          }
          _clearPendingLateJoinRosterSlots(slots, 'host roster');
          _activeRoster = new Set(slots);
          _fileRosterControllerMask(rosterFrame, slots, 'roster');
          const addedSlots = slots.filter((slot) => _isValidPlayerSlot(slot) && !previousRoster?.has(slot));
          for (const slot of addedSlots) {
            if (slot !== _playerSlot && _admissionInputFloor(slot) > 0) _awaitFirstInputAfterReset[slot] = true;
          }
          if (_phase === PHASE_RUNNING && addedSlots.length > 0) {
            _startLateJoinInputBootstrap('roster added slot', addedSlots);
          }
          _noteJoinRoster(rosterFrame, slots, addedSlots, maskScheduled);
          // Always use 4 (KN_MAX_PLAYERS) so the C engine covers all
          // slots regardless of gaps (e.g. roster [0,1,3]). Empty slots
          // get zero predictions — harmless since no input arrives.
          rb_numPlayers = 4;
          const rosterMod = window.EJS_emulator?.gameManager?.Module;
          if (_useCRollback && rosterMod?._kn_set_num_players) {
            rosterMod._kn_set_num_players(rb_numPlayers);
          }
          _syncLog(`ROSTER received: frame=${rosterFrame} slots=[${slots.join(',')}]`);
        }
        // Sent by pages from before the Remix menu phase lock was removed.
        if (e.data.startsWith('phase:')) return;
        if (e.data.startsWith('menu-ready:')) {
          if (_isPeerPendingLateJoin(remoteSid, peer)) {
            if (!peer._pendingLateJoinMenuReadyDroppedLogged) {
              peer._pendingLateJoinMenuReadyDroppedLogged = true;
              _syncLog(`dropping menu-ready from pending late-join peer slot=${peer.slot} sid=${remoteSid}`);
            }
            return;
          }
          const parts = e.data.split(':');
          const readyFrame = parseInt(parts[1], 10);
          const readyScene = parseInt(parts[2], 10);
          if (peer.slot !== null && peer.slot !== undefined) {
            const prev = _menuStartReadyPeers[peer.slot];
            _menuStartReadyPeers[peer.slot] = {
              frame: Number.isFinite(readyFrame) ? readyFrame : -1,
              scene: Number.isFinite(readyScene) ? readyScene : 0,
            };
            if (!prev) {
              _syncLog(`MENU-BARRIER peer-ready slot=${peer.slot} frame=${readyFrame} scene=${readyScene}`);
            }
          }
          return;
        }
        if (e.data === 'leaving') {
          peer._intentionalLeave = true;
          return;
        }
        if (e.data.startsWith('resend:')) {
          const resendFrame = parseInt(e.data.split(':')[1], 10);
          const localInput = _localInputs[resendFrame];
          // At most one line a second per peer (a stall asks every 500 ms
          // for every frame missing): the count says how many it covers.
          const resendLog = (_resendLog[peer.slot] ??= { at: -Infinity, lastAt: 0, count: 0 });
          resendLog.count++;
          const resendNow = performance.now();
          resendLog.lastAt = resendNow;
          if (resendNow - resendLog.at >= INPUT_OOR_LOG_EVERY_MS) {
            _syncLog(
              `RESEND f=${_frameNum} slot=${peer.slot} frame=${resendFrame} have=${localInput !== undefined} ` +
                `via=${peer.dc === ch ? 'same' : 'other'} dc=${peer.dc?.readyState ?? 'none'} chId=${ch.id ?? -1} ` +
                `count=${resendLog.count} wall=${Date.now()}`,
            );
            resendLog.at = resendNow;
            resendLog.count = 0;
          }
          if (localInput !== undefined) {
            try {
              peer.dc.send(KNShared.encodeInput(resendFrame, localInput).buffer);
              _confirmAuthoredOwnerInput(resendFrame);
            } catch (_) {}
          }
          return;
        }
        if (e.data.startsWith('dropped:')) {
          // Only the host drops a player.
          if (peer.slot !== 0) {
            _syncLog(`dropped: from slot ${peer.slot} refused (not the host)`);
            return;
          }
          _endMatchDropped(e.data.slice('dropped:'.length));
          return;
        }
        if (e.data.startsWith('recovery-settled:')) {
          const [, beforeText, idText] = e.data.split(':');
          const before = Number(beforeText);
          if (
            _isValidPlayerSlot(peer.slot) &&
            Number.isSafeInteger(before) &&
            before >= 0 &&
            before <= _frameNum + INPUT_FUTURE_MARGIN_FRAMES
          ) {
            _recovery.acknowledge(peer.slot, before, Number(idText));
          }
          return;
        }
        if (e.data.startsWith('inputs-settled:')) {
          // The peer was moved forward by a resync and never made its inputs
          // from before this frame (_settleInputsAtResync). Only a frame this
          // page could be waiting on is accepted, so the message cannot
          // switch the gap check off for inputs still to come.
          const settled = parseInt(e.data.split(':')[1], 10);
          if (
            _isValidPlayerSlot(peer.slot) &&
            Number.isFinite(settled) &&
            settled >= 0 &&
            settled <= _frameNum + INPUT_FUTURE_MARGIN_FRAMES &&
            !_hostMatchUnverified() &&
            (!_hostReconnectDebts.has(peer.slot) || !_hostReconnectBlocksNativeCapture())
          ) {
            _inputSettledBefore[peer.slot] = Math.max(_inputSettledBefore[peer.slot] ?? 0, settled);
            _inputSettledAckBefore[peer.slot] = Math.max(_inputSettledAckBefore[peer.slot] ?? -1, settled);

            _syncLog(`INPUTS-SETTLED slot=${peer.slot} before=${settled} f=${_frameNum}`);
          }
          return;
        }
        if (e.data === 'peer-resumed') {
          const known = _knownPlayers[remoteSid];
          const name = known ? known.playerName : `P${(peer.slot ?? 0) + 1}`;
          _config?.onToast?.(`${name} returned`);
          return;
        }
        if (
          _isPeerPendingLateJoin(remoteSid, peer) &&
          (e.data.startsWith('rb-check:') ||
            e.data.startsWith('rb-final:') ||
            e.data.startsWith('rb-blocks:') ||
            e.data.startsWith('rb-subhash:') ||
            e.data.startsWith('rb-regions:'))
        ) {
          return;
        }
        // Rollback state checksum verification
        if (e.data.startsWith('rb-final:')) {
          // A peer's gameplay hash of a frame it can no longer roll back:
          // rb-final:<frame>:<gameplay hash>:<game state hash>. The book
          // compares it with ours once both are here (web/src/rb-check.ts).
          if (peer.slot === null || peer.slot === undefined) return;
          const parts = e.data.split(':');
          const outcome = _rbChecks().filePeer(peer.slot, parseInt(parts[1], 10), {
            gp: parseInt(parts[2], 10),
            game: parseInt(parts[3], 10),
          });
          if (outcome) _rbCheckOutcomes.push(outcome);
          return;
        }
        if (e.data.startsWith('rb-check:')) {
          // A page from before rb-final: the hash of the frame it had just
          // simulated, which may still be rolled back there. Not compared.
          if (!_rbLegacyCheckSlots.has(peer.slot)) {
            _rbLegacyCheckSlots.add(peer.slot);
            _syncLog(`RB-LEGACY-CHECK slot=${peer.slot}: peer sends unconfirmed hashes (older page); not compared`);
          }
          return;
        }
        if (e.data.startsWith('rb-blocks:')) {
          // Peer's per-64KB-block RDRAM hashes. Diff against our own on
          // mismatch to localize divergence to a specific block index.
          if (!_isValidPlayerSlot(peer.slot) || e.data.length > 65600) return;
          const firstColon = e.data.indexOf(':');
          const secondColon = e.data.indexOf(':', firstColon + 1);
          if (secondColon < 0) return;
          const checkFrame = parseInt(e.data.slice(firstColon + 1, secondColon), 10);
          const peerBlocksHex = e.data.slice(secondColon + 1);
          if (
            !Number.isSafeInteger(checkFrame) ||
            checkFrame < 0 ||
            Math.abs(checkFrame - _frameNum) > 240 ||
            peerBlocksHex.length > 65536
          ) {
            return;
          }
          if (!window._rbPendingBlocks) window._rbPendingBlocks = {};
          // Keyed by frame and sender: with three or four players each peer
          // sends a snapshot of the same frame. Cap map size to bound memory.
          const key = `${checkFrame}:${peer.slot}`;
          if (!(key in window._rbPendingBlocks)) {
            const keys = Object.keys(window._rbPendingBlocks);
            if (keys.length >= 64) delete window._rbPendingBlocks[keys[0]];
          }
          window._rbPendingBlocks[key] = peerBlocksHex;
          return;
        }
        if (e.data.startsWith('rb-subhash:')) {
          // Sub-region hashes from peer — used to narrow divergence within
          // a 64KB region down to a 256-byte sub-chunk. Format:
          //   rb-subhash:<frame>:<regionIdx>:<csv of FNV hashes>
          if (!_isValidPlayerSlot(peer.slot) || e.data.length > 65600) return;
          const parts = e.data.split(':');
          if (parts.length >= 4) {
            const subFrame = parseInt(parts[1], 10);
            const subRi = parseInt(parts[2], 10);
            const subCsv = parts.slice(3).join(':');
            if (
              !Number.isSafeInteger(subFrame) ||
              subFrame < 0 ||
              Math.abs(subFrame - _frameNum) > 240 ||
              !Number.isSafeInteger(subRi) ||
              subRi < 0 ||
              subRi > 1024 ||
              subCsv.length > 65536
            ) {
              return;
            }
            if (!window._rbPendingSubHashes) window._rbPendingSubHashes = {};
            const key = `${subFrame}:${subRi}:${peer.slot}`;
            if (!(key in window._rbPendingSubHashes)) {
              const keys = Object.keys(window._rbPendingSubHashes);
              if (keys.length >= 64) delete window._rbPendingSubHashes[keys[0]];
            }
            window._rbPendingSubHashes[key] = subCsv;
          }
          return;
        }
        if (e.data.startsWith('rb-regions:')) {
          // Peer's per-region savestate-buffer hashes (32 regions covering
          // headers / DMA regs / RDRAM / SP mem / PIF / TLB / cp0 / cp1 /
          // event queue / fb tracker). On RB-CHECK mismatch, we diff these
          // against our own to localize divergence to a specific region —
          // crucial for finding non-RDRAM determinism gaps that the existing
          // rb-blocks (RDRAM-only) diagnostic can't see.
          if (!_isValidPlayerSlot(peer.slot) || e.data.length > 65600) return;
          const firstColon = e.data.indexOf(':');
          const secondColon = e.data.indexOf(':', firstColon + 1);
          if (secondColon < 0) return;
          const checkFrame = parseInt(e.data.slice(firstColon + 1, secondColon), 10);
          const peerRegionsCsv = e.data.slice(secondColon + 1);
          if (
            !Number.isSafeInteger(checkFrame) ||
            checkFrame < 0 ||
            Math.abs(checkFrame - _frameNum) > 240 ||
            peerRegionsCsv.length > 65536
          ) {
            return;
          }
          if (!window._rbPendingRegions) window._rbPendingRegions = {};
          const key = `${checkFrame}:${peer.slot}`;
          if (!(key in window._rbPendingRegions)) {
            const keys = Object.keys(window._rbPendingRegions);
            if (keys.length >= 64) delete window._rbPendingRegions[keys[0]];
          }
          window._rbPendingRegions[key] = peerRegionsCsv;
          return;
        }
        // Host-authoritative delay for rollback mode.
        //
        // CRITICAL: this message is the source of truth for delay across all
        // peers. Two cases:
        //   1. Init has not happened yet (deferred) → run init now with
        //      this delay. Both peers end up symmetric.
        //   2. Init already happened → can only update DELAY_FRAMES variable;
        //      C engine is locked in. This is the legacy buggy path —
        //      kept here only for the case where init somehow happened
        //      first (shouldn't happen for guests now).
        if (e.data.startsWith('rb-delay:')) {
          // Only the host's word: a waiting guest arms with it, or stops on a
          // start frame other than its own, so another player's would let it
          // stop any guest's start (the same rule as rb-transport).
          if (_peers[remoteSid]?.slot !== 0) {
            _syncLog(`rb-delay: from slot=${_peers[remoteSid]?.slot ?? 'unknown'} ignored — not the host`);
            return;
          }
          const hostDelay = _hostDelayFrom(e.data.split(':')[1]);
          if (hostDelay >= 0) {
            window._rbHostDelay = hostDelay;
            if (window._rbPendingInit) {
              _guestStart('rb-delay');
            } else if (_useCRollback && hostDelay !== DELAY_FRAMES) {
              // Armed already: the C engine's delay is set, and JS must
              // apply inputs with the same one, so nothing changes here.
              _syncLog(`rb-delay: WARN host says delay=${hostDelay} but this page runs ${DELAY_FRAMES}`);
            }
          }
          return;
        }
        // Host-authoritative init frame: parallels rb-delay. Sent by host
        // from inside doRollbackInit so the value reflects the moment of
        // init (which can land at a different _frameNum than rb-delay's
        // game-start broadcast for the SR deferred-init path). Guest uses
        // this value in _kn_set_frame so both engines initialize rb.frame
        // to the same number; without this, asymmetric pacing during the
        // menu phase can leave the two engines off by N frames forever,
        // and exchanged input-frame numbers no longer correspond to the
        // same simulation point on both sides.
        if (e.data.startsWith('rb-init-frame:')) {
          if (_peers[remoteSid]?.slot !== 0) {
            _syncLog(`rb-init-frame: from slot=${_peers[remoteSid]?.slot ?? 'unknown'} ignored — not the host`);
            return;
          }
          const hostInitFrame = parseInt(e.data.split(':')[1], 10);
          if (Number.isFinite(hostInitFrame) && hostInitFrame >= 0) {
            window._rbHostInitFrame = hostInitFrame;
            if (window._rbPendingInit) _guestStart('rb-init-frame');
          }
          return;
        }
        // P2/T4: host-authoritative transport mode for rollback input packets.
        // Parallel to rb-delay: guests adopt the host's policy.
        if (e.data.startsWith('rb-transport:')) {
          const mode = e.data.slice('rb-transport:'.length);
          // Only the host's word sets the transport. A guest's would let any
          // player flip it, and each flip to reliable makes this page send
          // every peer up to RB_RESEND_AT_SWITCH_MAX inputs again.
          if (_peers[remoteSid]?.slot !== 0) {
            _syncLog(`rb-transport: ${mode} from slot=${_peers[remoteSid]?.slot ?? 'unknown'} ignored — not the host`);
            return;
          }
          // Told to leave the unreliable channel: the same switch as a
          // fallback, so the inputs not acked go out again.
          if (mode !== 'unreliable' && _rbTransport === 'unreliable') _switchInputsToReliable('rb-transport');
          _rbTransport = mode === 'dual' || mode === 'unreliable' ? mode : 'reliable';
          _syncLog(`rb-transport: host=${mode} adopted=${_rbTransport}`);
          return;
        }
        // State sync: the number of the request that follows on this channel.
        if (e.data.startsWith(RECONNECT_PROOF_REQUEST + ':')) {
          _receiveReconnectProofRequest(remoteSid, Number(e.data.slice(RECONNECT_PROOF_REQUEST.length + 1)), 'dc', ch);
          return;
        }
        if (e.data.startsWith('sync-request-id:')) {
          if (_playerSlot === 0) syncRequestIdNext = _requestIdFrom(Number(e.data.substring(16)));
          return;
        }
        // State sync: host received request from guest (sent on lockstep DC)
        if (
          _playerSlot === 0 &&
          (e.data === 'sync-request' ||
            e.data === 'sync-request-full' ||
            e.data === 'sync-request-regions' ||
            e.data.startsWith('sync-request-at:') ||
            e.data.startsWith('sync-request-full-at:'))
        ) {
          // The number is for this request only, answered or not.
          const requestId = syncRequestIdNext;
          syncRequestIdNext = 0;
          const now = Date.now();
          const lastRequest = _syncRequestCooldowns.get(remoteSid) || 0;
          if (now - lastRequest < _SYNC_REQUEST_COOLDOWN_MS) {
            _syncLog(`rate-limited sync-request from ${remoteSid}`);
            return;
          }
          _syncRequestCooldowns.set(remoteSid, now);
          // Every answer is full, whichever form was asked for (an older
          // page may still send a plain `sync-request`).
          _syncLog(`received ${e.data} from ${remoteSid}`);
          // Coordinated: parse target frame and schedule capture there.
          // Immediate (no -at: suffix): push now — used for reconnect/visibility/network-change.
          const colonIdx = e.data.lastIndexOf(':');
          const targetFrame =
            e.data.includes('-at:') && colonIdx >= 0 ? parseInt(e.data.substring(colonIdx + 1), 10) : NaN;
          if (!isNaN(targetFrame) && targetFrame > _frameNum) {
            // Replace any existing request from this guest so requests don't stack
            _scheduledSyncRequests = _scheduledSyncRequests.filter((r) => r.targetSid !== remoteSid);
            if (_directAnswerNewest.get(remoteSid)?.replayRetry) _directAnswerNewest.delete(remoteSid);
            // I1 (MF3): record wall-clock deadline so the drain
            // loop below can process the request immediately at
            // current frame if frame pacing can't reach targetFrame
            // in time.
            _scheduledSyncRequests.push({
              targetFrame,
              targetSid: remoteSid,
              requestId,
              deadlineAt: performance.now() + SYNC_COORD_TIMEOUT_MS,
            });
            _armScheduledSyncClock();
            _syncLog(`coord sync scheduled for ${remoteSid} at frame ${targetFrame}`);
          } else {
            _answerDirectSyncRequest(remoteSid, requestId, { requestChannel: ch });
          }
        }
        // JSON messages
        if (e.data.charAt(0) === '{') {
          try {
            const msg = JSON.parse(e.data);
            if (msg.type === 'save-state' || msg.type === 'late-join-state') {
              // Emulator state is taken only from the host's own channel,
              // as on the relay: any other peer could push one otherwise.
              if (peer.slot !== 0) _syncLog(`${msg.type} on the channel of slot ${peer.slot} refused`);
              else if (msg.type === 'save-state') handleSaveStateMsg(msg);
              else handleLateJoinState(msg);
            } else if (msg.type === 'delay-ping') {
              peer.dc.send(JSON.stringify({ type: 'delay-pong', ts: msg.ts }));
              if (msg.packedDigestV1 === true && peer.dc === ch) window.KNDesync?.notePackedDigestChannel?.(ch);
              const historyCap = window.KNCore.repeatedInputHistoryCap;
              if (historyCap && msg[historyCap] === true && peer.dc === ch) _repeatInputHistoryChannels.add(ch);
            } else if (msg.type === 'delay-pong') {
              handleDelayPong(msg.ts, peer);
            } else if (msg.type === 'lockstep-ready') {
              peer.delayValue = msg.delay || 2;
              peer.fixedDelay =
                Number.isInteger(msg.fixedDelay) && msg.fixedDelay > 0
                  ? window.KNCore.play.delay.sanitizeFrameDelay(msg.fixedDelay)
                  : undefined;
              peer.rollbackCaps = msg.caps && typeof msg.caps === 'object' ? msg.caps : {};
              if (peer.dc === ch)
                _reconnectProofPeers.set(
                  _knownPlayers[remoteSid]?.socketId || remoteSid,
                  peer.rollbackCaps[RECONNECT_PROOF_CAP] === true,
                );
              _maskCapablePeers.set(remoteSid, window.KNCore.controllerMask.canScheduleMask(msg.caps));
              if (peer.rollbackCaps[window.KNCore.checkpoint.CHECKPOINT_CAP] === true)
                _checkpointCaps.add(_currentSid(remoteSid));
              else _checkpointCaps.delete(_currentSid(remoteSid));
              _lockstepReadyPeers[remoteSid] = true;
              _noteStartStep(peer.slot);
              checkAllLockstepReady();
            } else if (msg.type === 'digest') {
              if (window.KNDesync) {
                KNDesync.onPeerDigest(remoteSid, msg);
              }
            } else if (msg.type === window.KNDesync?.packedDigestType) {
              window.KNDesync.onPackedPeerDigest(remoteSid, msg);
            } else if (_onUnhandledMessage) {
              _onUnhandledMessage(remoteSid, msg);
            }
          } catch (_) {}
        }
        return;
      }

      // Binary: encoded input.
      //   Legacy formats: 16 bytes (no ack) or 20 bytes (with ack).
      //   New format (rollback P2 redundancy): 24 + 16*N bytes, 0 ≤ N ≤ 8.
      //   All formats are int32-aligned, so byteLength % 4 === 0.
      if (
        e.data instanceof ArrayBuffer &&
        e.data.byteLength >= 16 &&
        e.data.byteLength <= 256 &&
        e.data.byteLength % 4 === 0
      ) {
        _processInputPacket(remoteSid, peer, e.data, ch);
      }
    };
    return { opened: onOpen, closed: onClose };
  };

  // -- Sync-state data channel -----------------------------------------------
  // Separate low-priority DC for all state transfer traffic (proactive pushes
  // and explicit resync). Keeping state off the lockstep DC prevents 1MB state
  // bursts from queuing ahead of 16-byte input messages on the same SCTP stream,
  // which caused 200-450ms FRAME-CAPs every proactive push cycle.

  const setupSyncDataChannel = (_remoteSid, ch) => {
    ch.binaryType = 'arraybuffer';
    // Only replacement of the authenticated host channel resets assembly.
    // Other peers opening a sync channel must not discard the host's bytes.
    const ownsAssembly = () =>
      window.KNCore.syncSend.mayReceiveState(_peers[_remoteSid]?.slot ?? -1, _peers[_remoteSid]?.syncDc === ch);
    if (ownsAssembly()) {
      _syncExpected = 0;
      _syncChunks = [];
      _syncChunksBytes = 0;
      _syncExtras = null;
      _syncChunkSessionId++;
      if (_syncChunkTimeoutTimer) clearTimeout(_syncChunkTimeoutTimer);
      _syncChunkTimeoutTimer = null;
      _rearmSyncChunkDeadline = null;
    }
    // Guest: the request the next state on this channel answers, sent just
    // ahead of its header. It lives and dies with the channel.
    let syncAnswerIdNext = 0;
    let recoveryIdNext = 0;
    let proofForAssembly = 0;
    let proofScopeAssembly = null;
    let extrasNext = null;
    ch.onmessage = (e) => {
      // Check every message, including binary chunks and answer ids. A
      // replaced host channel is stale even though its peer still has slot 0.
      if (!ownsAssembly()) {
        if (typeof e.data === 'string' && e.data.startsWith('sync-start:')) {
          _syncLog(`state header refused: from non-current host channel sid=${_remoteSid}`);
        }
        return;
      }
      if (typeof e.data === 'string') {
        if (!_peerBoundary().peerText('sync-state', e.data)) return;
        if (e.data.startsWith('sync-recovery-id:')) {
          const id = Number(e.data.substring(17));
          recoveryIdNext = _peers[_remoteSid]?.slot === 0 && Number.isSafeInteger(id) && id > 0 ? id : 0;
          return;
        }
        // Only the host sends a state (the rule for headers below).
        if (e.data.startsWith('sync-extras:')) {
          extrasNext = _peers[_remoteSid]?.slot === 0 ? _resyncExtrasFromText(e.data) : null;
          return;
        }
        if (e.data.startsWith('sync-answer-id:')) {
          syncAnswerIdNext = _requestIdFrom(Number(e.data.substring(15)));
          // Only the host's word says what the host does.
          if (syncAnswerIdNext > 0 && _peers[_remoteSid]?.slot === 0) _hostNumbersAnswers = true;
          return;
        }
        // A state comes only from the host: pushSyncState sends nothing on a
        // page that is not slot 0, so a header from any other peer is not
        // one, and is not taken (the same rule as `rb-transport:`). Refused
        // here, the binary chunks after it are dropped as unexpected.
        if (e.data.startsWith('sync-start:') && _peers[_remoteSid]?.slot !== 0) {
          _syncLog(
            `state header refused: from slot=${_peers[_remoteSid]?.slot ?? 'none'} sid=${_remoteSid}, not the host`,
          );
          return;
        }
        const armSyncChunkDeadline = () => {
          if (_syncChunkTimeoutTimer) clearTimeout(_syncChunkTimeoutTimer);
          const sessionId = _syncChunkSessionId;
          const transferAnswers = _syncAnswerFor;
          const onChunkDeadline = () => {
            _syncChunkTimeoutTimer = null;
            _rearmSyncChunkDeadline = null;
            if (sessionId !== _syncChunkSessionId || _syncExpected <= 0) return;
            const received = _syncChunks.length;
            if (_answersAnOlderRequest(transferAnswers)) {
              // The transfer answered a request given up on: the newer one
              // that is out keeps its own deadline and is not asked again.
              _syncLog(
                `sync chunks timeout: ${received}/${_syncExpected} for older request ${transferAnswers} ` +
                  `(newest=${_resyncRequestId}) — dropped`,
              );
              _syncChunks = [];
              _syncChunksBytes = 0;
              _syncExpected = 0;
              return;
            }
            _syncLog(
              `sync chunks timeout: ${received}/${_syncExpected} chunks, none for ${SYNC_CHUNK_TIMEOUT_MS}ms — requesting socket full sync`,
            );
            _syncChunks = [];
            _syncChunksBytes = 0;
            _syncExpected = 0;
            _resyncRequestInFlight = false;
            _requestSocketFullResync('sync-chunk-timeout');
          };
          _rearmSyncChunkDeadline = () => {
            if (sessionId !== _syncChunkSessionId) return;
            if (_syncChunkTimeoutTimer) clearTimeout(_syncChunkTimeoutTimer);
            _syncChunkTimeoutTimer = setTimeout(onChunkDeadline, SYNC_CHUNK_TIMEOUT_MS);
          };
          _rearmSyncChunkDeadline();
        };
        // Guest: incoming state transfer header
        if (e.data.startsWith('sync-start:')) {
          const parts = e.data.split(':');
          const expected = parseInt(parts[2], 10);
          if (!Number.isSafeInteger(expected) || expected < 1 || expected > MAX_SYNC_CHUNKS) {
            _syncLog(`sync-start rejected: invalid expected=${parts[2]} (must be 1..${MAX_SYNC_CHUNKS})`);
            _syncExpected = 0;
            _syncChunks = [];
            _syncChunksBytes = 0;
            recoveryIdNext = 0;
            extrasNext = null;
            syncAnswerIdNext = 0;
            _syncChunkSessionId++;
            if (_syncChunkTimeoutTimer) {
              clearTimeout(_syncChunkTimeoutTimer);
              _syncChunkTimeoutTimer = null;
            }
            _rearmSyncChunkDeadline = null;
            return;
          }
          proofForAssembly = _requestIdFrom(Number(parts[5]));
          proofScopeAssembly = _reconnectAnswerScope(_remoteSid);
          _syncFrame = parseInt(parts[1], 10);
          _syncExpected = expected;
          _syncIsFull = parts[3] === '1';
          _syncIsProactive = parts[4] === '1';
          _syncRecoveryId = recoveryIdNext;
          recoveryIdNext = 0;
          _syncExtras = extrasNext;
          extrasNext = null;
          _syncAnswerFor = proofForAssembly || syncAnswerIdNext;
          if (proofForAssembly) _hostNumbersAnswers = true;
          syncAnswerIdNext = 0;
          _syncChunks = [];
          _syncChunksBytes = 0;
          _syncLastChunkProgressLogAt = 0;
          _syncChunkSessionId++;
          armSyncChunkDeadline();
          _syncLog(
            `sync-start received: frame=${_syncFrame} expected=${_syncExpected} full=${_syncIsFull} proactive=${_syncIsProactive}`,
          );
          return;
        }
      }
      // Binary: sync state chunks
      if (e.data instanceof ArrayBuffer) {
        if (_syncExpected > 0) {
          if (_syncChunksBytes + e.data.byteLength > MAX_SYNC_COMPRESSED_BYTES) {
            _syncLog(
              `sync chunks dropped: cumulative ${_syncChunksBytes + e.data.byteLength}B exceeds ${MAX_SYNC_COMPRESSED_BYTES}B cap`,
            );
            _syncChunks = [];
            _syncChunksBytes = 0;
            _syncExpected = 0;
            _syncChunkSessionId++;
            if (_syncChunkTimeoutTimer) {
              clearTimeout(_syncChunkTimeoutTimer);
              _syncChunkTimeoutTimer = null;
            }
            _rearmSyncChunkDeadline = null;
            return;
          }
          _syncChunksBytes += e.data.byteLength;
          _syncChunks.push(new Uint8Array(e.data));
          const now = performance.now();
          if (
            _syncChunks.length === 1 ||
            _syncChunks.length === _syncExpected ||
            now - _syncLastChunkProgressLogAt >= 1000
          ) {
            _syncLastChunkProgressLogAt = now;
            _syncLog(`sync chunks progress: ${_syncChunks.length}/${_syncExpected}`);
          }
          if (_syncChunks.length < _syncExpected) {
            // Progress: the deadline starts again.
            _rearmSyncChunkDeadline?.();
          } else {
            if (_syncChunkTimeoutTimer) {
              clearTimeout(_syncChunkTimeoutTimer);
              _syncChunkTimeoutTimer = null;
            }
            _rearmSyncChunkDeadline = null;
            _syncLog(`sync chunks complete: ${_syncChunks.length}/${_syncExpected} chunks received`);
            handleSyncChunksComplete(ownsAssembly, proofScopeAssembly, proofForAssembly);
          }
          return;
        }
        _syncLog(`WARN: binary data (${e.data.byteLength}B) on sync-state DC but _syncExpected=0 — dropped`);
      }
    };
  };

  // -- Per-peer state cleanup (Invariant I2) --------------------------------

  const clearPeerStallTimers = (slot) => {
    _rbInputStallAt.delete(slot);
    _lockstepWaitAt.delete(slot);
  };

  const resetPeerRollbackTransport = (peer, sid, reason) => {
    if (!peer) return;
    peer.rbDc = null;
    peer.rbDcUnreliable = false;
    if (sid) _dcBufferStaleStreak[sid] = 0;
    // Optional delivery changes do not restart a simulation wait.
    _syncLog(`RB-TRANSPORT-RESET slot=${peer.slot ?? 'null'} reason=${reason}`);
  };

  // C-side of resetPeerState: the rollback engine's slot of the peer. Not for
  // a slot a cut governs (its ring holds the cut, _cutRemovedInput), nor when
  // the caller cuts it next (`keepCoreSlot`: the host dropping a player, a
  // guest hearing it removed, both under the scheduled rule). The same player
  // going on in the same slot, not held as a phantom, keeps it as it is
  // (KNCore.peerReset, specs/reconnect_inputs.qnt reconnect_history): every input of it C
  // predicts stays recorded as a prediction, and its real input, when it
  // comes, is checked against it. Any other reset empties it: slot_active is
  // sticky once kn_feed_input has seen the slot, and the next player in it
  // must not be predicted from this one's inputs.
  // Only an actual native reset, not the pacing flag or a state load,
  // removes past-window phantom predictions from this slot.
  const _resetCoreSlot = (slot, reason, keepCoreSlot, unsafeHistory) => {
    if (!_useCRollback || keepCoreSlot || _cutGoverns(slot)) return false;
    const listed = !_activeRoster || _activeRoster.has(slot);
    if (window.KNCore.peerReset.keepsCoreSlot(reason, listed, unsafeHistory)) {
      _syncLog(`PEER-RESET-KEEPS-CORE slot=${slot} reason=${reason}`);
      return true;
    }
    const mod = window.EJS_emulator?.gameManager?.Module;
    if (!mod?._kn_rollback_slot_reset) return;
    // On the scheduled rule the inputs the frames still in the ring ran
    // with go back in as real ones: a replay of those frames runs them
    // again unchanged (an emptied ring ran them neutral), and a removal
    // cut heard later sees what the page applied (_cutRemovedInput).
    const ran = _maskMatchScheduled && _maskSchedule.active() ? _ringInputsRan(mod, slot) : [];
    mod._kn_rollback_slot_reset(slot);
    _corePhantomHistory.delete(slot);
    for (const { tag, i } of ran) {
      _feedWatchedFrame(mod, slot, tag, () => mod._kn_feed_input(slot, tag, i.buttons, i.lx, i.ly, i.cx, i.cy));
    }
    if (ran.length) _syncLog(`PEER-RESET-KEEPS slot=${slot} inputs ${ran[0].tag}..${ran.at(-1).tag}`);
  };

  /**
   * Resets ALL per-peer state for a given slot. This is the single
   * authoritative cleanup path for peer disconnects, reconnects,
   * phantom clears, tab-visibility resets, and game stop.
   *
   * Invariant I2 ("Reconnect starts clean"): every disconnect,
   * reconnect, or cleanup path must route through this function.
   * Adding new per-peer state without updating this function is a
   * code-review-level violation.
   *
   * See docs/netplay-invariants.md §I2.
   *
   * Fields reset for slot-indexed globals:
   *   - _remoteInputs[slot]            (input buffer)
   *   - _peerInputStarted[slot]        (first-input-received flag)
   *   - _lastRemoteFramePerSlot[slot]  (highest received frame)
   *   - _peerLastAdvanceTime[slot]     (wall-clock of last new frame)
   *   - _peerPhantom[slot]             (dead-peer flag)
   *   - _inputLateLogTime[slot]        (rate-limit timestamp)
   *   - _auditLastRemote[slot]         (last audited remote input)
   *   - _lateJoinActivatedAtFrame[slot] (post-activation grace window)
   *   - _lateJoinSeededInputFrames[slot] (seeded late-join input frames)
   *   - _hostNumbersAnswers            (slot 0 only: learned from the host)
   *
   * Fields reset for per-peer-object state (if peer provided):
   *   - peer._spectatorOffer (pending media retry)
   *   - peer.lastAckFromPeer
   *   - peer.lastFrameFromPeer
   *   - peer.lastAckAdvanceTime
   *
   * Shared queues filtered to remove entries for this slot:
   *   - _pendingCInputs (by slot)
   *   - _scheduledSyncRequests (by targetSid if sid provided; bumps
   *     _syncQueueGen so an in-flight push can't requeue for it, and a
   *     state transfer queued or running for it is dropped)
   *   - _syncSendChains (by sid): that peer's chain of state transfers
   *
   * C engine's slot: _resetCoreSlot (kept when the same player goes on in it).
   * Its phantom-history marker survives until a native slot reset or init.
   *
   * @param {number} slot - player slot to clear (0-3)
   * @param {string} reason - short human-readable reason for the reset;
   *   used in PEER-RESET log and analyze_match.py attribution
   * @param {Object} [opts] - optional extras
   * @param {Object} [opts.peer] - peer object to clear ack state on
   * @param {string} [opts.sid] - socket.io sid to filter scheduled syncs
   */
  const resetPeerState = (slot, reason, opts = {}) => {
    // Clean up sid-keyed and peer-object state even when slot is null/undefined
    // (spectators or peers not yet assigned a slot) so nothing leaks across resets.
    const unsafeHistory = slot !== null && slot !== undefined && _corePhantomHistory.has(slot);
    const wasCheckpointPhantom = slot !== null && slot !== undefined && (unsafeHistory || !!_peerPhantom[slot]);
    const keptSlotWaitAt = slot !== null && slot !== undefined ? _keptSlotFirstInputAt.get(slot) : undefined;
    if (opts.sid) {
      _endKeptOpen(opts.sid);
      _lateJoinReadyHandled.delete(opts.sid);
      _lateJoinStateSent.delete(opts.sid);
      _pendingLateJoinReadySids.delete(opts.sid);
      _lateJoinOfferedDelay.delete(opts.sid);
      // A joiner that was being served is gone: the pause is not kept for it.
      // The resume broadcasts the roster, and the caller has yet to drop this
      // peer from `_peers`: done now, the roster would list the joiner as a
      // player for one message. It goes out once the caller has finished.
      if (_lateJoinServing.delete(opts.sid) && _lateJoinPausedAt !== null) {
        const leftSid = opts.sid;
        queueMicrotask(() => _endLateJoinPauseIfNoneServed(`${reason} for ${leftSid}`));
      }
      _scheduledSyncRequests = _scheduledSyncRequests.filter((r) => r.targetSid !== opts.sid);
      _followUpWatches.delete(opts.sid);
      _directAnswerNewest.delete(opts.sid);
      _queuedSyncPushes.get(opts.sid)?.resolve?.(null);
      _queuedSyncPushes.delete(opts.sid);
      // A state push still in flight for this sid must not requeue into
      // the new peer session, and a transfer on its chain, running or still
      // queued, must not reach the new connection: each checks this
      // generation and stops (_syncTargetCurrent). The chain itself goes,
      // so the new connection's first transfer does not wait for them.
      _syncQueueGen[opts.sid] = (_syncQueueGen[opts.sid] || 0) + 1;
      if (slot !== null && slot !== undefined) {
        const wasUnsafe = wasCheckpointPhantom || _unsafeCheckpointRoutes.get(slot)?.key === opts.sid;
        _unsafeCheckpointRoutes.delete(slot);
        if (
          _playerSlot === 0 &&
          _checkpoint &&
          wasUnsafe &&
          opts.peer &&
          (reason === 'reconnect' || reason === 'mesh-heal')
        )
          _unsafeCheckpointRoutes.set(slot, _pinCheckpointRoute(opts.sid, opts.peer));
      }
      delete _syncSendChains[opts.sid];
      delete _syncChainMovedAt[opts.sid];
      if (typeof _dcBufferStaleStreak !== 'undefined') delete _dcBufferStaleStreak[opts.sid];
    }
    if (opts.peer) {
      opts.peer._spectatorOffer?.cancel();
      opts.peer._spectatorOffer = null;
      if (typeof clearPeerReconnectTimers === 'function') clearPeerReconnectTimers(opts.peer);
      opts.peer.lastAckFromPeer = -1;
      opts.peer.lastFrameFromPeer = -1;
      opts.peer.lastAckAdvanceTime = 0;
      opts.peer.rbTransport = null;
    }
    if (slot === null || slot === undefined) return;
    _clearPendingLateJoinPeer(opts.sid || null, slot, reason);
    // A player that comes back is measured from its next start step.
    _startSteps.delete(slot);

    // Slot-indexed globals. A transport reset does not change host admission.
    _armHostReconnectDebt(slot, reason, opts.sid, unsafeHistory);
    const inputWindow = _lateJoinInputWindows.get(slot);
    if (inputWindow) inputWindow.primed = false;
    _clearSlotInputState(slot);
    delete _peerLastAdvanceTime[slot];
    delete _peerPhantom[slot];
    delete _inputLateLogTime[slot];
    delete _auditLastRemote[slot];
    if (typeof _menuStartReadyPeers !== 'undefined') delete _menuStartReadyPeers[slot];
    // RB-CHECK values it sent and not yet compared; whether it is an older page.
    _rbCheckBook?.forgetPeer(slot);
    _rbLegacyCheckSlots.delete(slot);
    _trainingCapture?.pause();

    // What this guest learned about the host's answers: the host that comes
    // back may be on another version.
    if (slot === 0) _hostNumbersAnswers = false;

    // Shared queues — filter out entries for this slot
    for (let i = _pendingCInputs.length - 1; i >= 0; i--) {
      if (_pendingCInputs[i].slot === slot) _pendingCInputs.splice(i, 1);
    }

    // Stall tracking — if we were stalled waiting on this slot's apply
    // frame, clear tracking so the stall clock restarts cleanly once a
    // new peer fills the slot.
    clearPeerStallTimers(slot);

    const kept = _resetCoreSlot(slot, reason, !!opts.keepCoreSlot, unsafeHistory);

    // Every kept slot starts with no JS input frontier, even during a
    // mesh heal or while a non-host has removed just the transport.
    if (reason === 'reconnect' || kept) _awaitFirstInputAfterReset[slot] = true;
    if (kept) _keptSlotFirstInputAt.set(slot, keptSlotWaitAt ?? null);
    _syncLog(`PEER-RESET slot=${slot} reason=${reason}`);
  };

  // -- Peer disconnect (drop handling) ---------------------------------------

  const handlePeerDisconnect = (remoteSid, lostAttempt = _peers[remoteSid]?.pc?._knAttempt) => {
    const peer = _peers[remoteSid];
    if (!peer) return;
    void lostAttempt;
    if (peer.slot === 0 && _playerSlot !== 0 && (_awaitingLateJoinState || _isApplyingLateJoinState)) {
      _lateJoinLostHost = true;
      _syncLog('late-join: lost the channel to the host before loading; a resync follows the load');
    }
    _handlePeerDisconnect(remoteSid, peer);
    // A guest that lost its channel to the host before its match runs: its
    // deadline on the host runs again (specs/start_group.qnt,
    // GUEST_DEADLINE_ON_LOSS).
    if (peer.slot === 0) _armHostAnswerDeadline(STARTUP_HOST_ANSWER_DEADLINE_MS, 'losing the channel to the host');
  };

  const _handlePeerDisconnect = (remoteSid, peer) => {
    if (peer._disconnectTimer) {
      clearTimeout(peer._disconnectTimer);
      peer._disconnectTimer = null;
    }

    if (_inStartupConnect() && peer.isInitiator && !peer._intentionalLeave) {
      _syncLog(`startup peer ${remoteSid} disconnected before the match runs — retrying`);
      retryStartupConnection(remoteSid);
      return;
    }

    if (_isPeerPendingLateJoin(remoteSid, peer)) {
      _syncLog(`pending late-join peer ${remoteSid} disconnected before activation`);
      // A player the host left out of the start whose page restarts to join
      // late has not gone: nobody is told it dropped.
      hardDisconnectPeer(remoteSid, { quiet: _leftOutKeptOpen.has(remoteSid) });
      return;
    }

    // If game is running and not an intentional leave, attempt reconnect (players only)
    if (_phase === PHASE_RUNNING && !peer._intentionalLeave && !_isSpectator && _isValidPlayerSlot(peer.slot)) {
      // H16: Prevent double-entry when pc.failed and dc.close fire back-to-back
      // (would overwrite peer._reconnectTimeout and launch duplicate reconnects).
      if (peer.reconnecting) return;
      _syncLog(`peer ${remoteSid} DC died — attempting reconnect`);

      // Zero their input but keep peer in _peers
      if (peer.slot !== null && peer.slot !== undefined) {
        try {
          writeInputToMemory(peer.slot, 0);
        } catch (_) {}
      }
      peer.reconnecting = true;
      peer.reconnectStart = Date.now();

      const known = _knownPlayers[remoteSid];
      const name = known ? known.playerName : `P${(peer.slot ?? 0) + 1}`;
      setStatus(`${name} disconnected — reconnecting & resyncing...`);
      _config?.onToast?.(`${name} disconnected. Reconnecting…`, 'warn', `peer:${peer.slot}`);
      _config?.onReconnecting?.(remoteSid, true);

      // Lower slot initiates reconnect
      if (_playerSlot < peer.slot) {
        attemptReconnect(remoteSid);
      }

      // 45-second timeout — give up and hard disconnect (allows up to 3 retry attempts)
      _armPeerReconnectTimeout(remoteSid, peer);

      return;
    }

    hardDisconnectPeer(remoteSid);
  };

  // `quiet`: the player is not gone, only out of this start
  // (_leaveOutOfStart), so nobody is told it dropped.
  // `tell`: why, sent to the player (`dropped:<tell>`) when the host drops it
  // with its channel open (specs/drop_is_final.qnt, TELL).
  const hardDisconnectPeer = (remoteSid, { quiet = false, tell = 'host' } = {}) => {
    const peer = _peers[remoteSid];
    if (!peer) return;
    const running = _phase === PHASE_RUNNING;
    if (_playerSlot === 0 && running && !quiet && !peer._intentionalLeave && peer.dc?.readyState === 'open') {
      try {
        peer.dc.send(`dropped:${tell}`);
      } catch (_) {}
    }
    clearStartupConnectWatchdog(peer);
    clearPeerReconnectTimers(peer);

    if (peer.slot !== null && peer.slot !== undefined) {
      try {
        writeInputToMemory(peer.slot, 0);
      } catch (_) {}
      // I2: route all per-peer cleanup through resetPeerState so
      // every field gets cleared consistently. Non-hosts must
      // preserve _peerInputStarted until the host's roster broadcast
      // removes the slot, so we save/restore that one field.
      if (_playerSlot === 0 || !_activeRoster) {
        // The host's roster broadcast below cuts this player's input by
        // frame (or empties its slot, on the immediate rule): it reads what
        // the slot ran first.
        const cutNext = _playerSlot === 0 && running && !!_activeRoster?.has(peer.slot);
        if (cutNext) _coreSlotsKeptForCut.add(peer.slot);
        resetPeerState(peer.slot, 'hard-disconnect', { peer, sid: remoteSid, keepCoreSlot: cutNext });
      } else {
        const startedBefore = _peerInputStarted[peer.slot];
        resetPeerState(peer.slot, 'hard-disconnect-non-host', { peer, sid: remoteSid });
        if (startedBefore) _peerInputStarted[peer.slot] = startedBefore;
      }
    } else {
      resetPeerState(null, 'hard-disconnect', { peer, sid: remoteSid });
    }

    const _leftSlot = peer.slot;
    // Only the host keeps whom it dropped: it owns the roster, and a guest
    // that kept it would refuse to heal a guest link for the rest of the
    // match (HOST_ONLY).
    if (_playerSlot === 0 && running) _droppedThisMatch.add(_peerKey(remoteSid));
    delete _peers[remoteSid];
    delete _lockstepReadyPeers[remoteSid];
    KNState.peers = _peers;
    _syncLog(`peer hard-disconnected: ${remoteSid} slot: ${peer.slot}`);
    if (_playerSlot === 0 && _phase === PHASE_RUNNING) {
      _broadcastRoster();
    }
    // P0-1 funnel: emit peer_left only from the host so the per-session timeline
    // doesn't get N duplicate events (one per remaining observer). Includes the
    // left peer's slot in meta so the admin view can attribute it correctly.
    if (quiet) return;
    if (_playerSlot === 0 && _leftSlot != null && _leftSlot !== undefined) {
      KNEvent('peer_left', '', { peer_slot: _leftSlot });
    }

    const known = _knownPlayers[remoteSid];
    const name = known ? known.playerName : `P${(peer.slot ?? 0) + 1}`;

    const remaining = getActivePeers();
    if (remaining.length === 0 && _phase === PHASE_RUNNING) {
      setStatus('All peers disconnected -- running solo');
    } else if (_phase === PHASE_RUNNING) {
      const count = remaining.length + 1;
      setStatus(`${name} dropped -- ${count} player${count > 1 ? 's' : ''} remaining`);
    }
    _config?.onToast?.(`${name} dropped`, 'warn', `peer:${peer.slot}`);
    _config?.onReconnecting?.(remoteSid, false);
    // A guest that gave up on its host (its 45 s, or its reconnect attempts
    // ran out) joins again late rather than playing on alone
    // (GUEST_LATE_JOIN). Not when the host left on purpose: the server ends
    // that match.
    if (_playerSlot !== 0 && _leftSlot === 0 && running && !peer._intentionalLeave) _endMatchDropped('lost-host');
  };

  const _MAX_RECONNECT_ATTEMPTS = 3;
  const _RECONNECT_ATTEMPT_TIMEOUT = 10000; // 10s per attempt
  const _RECONNECT_RETRY_DELAY = 3000; // 3s between retries

  const _armPeerReconnectTimeout = (remoteSid, peer) => {
    if (peer._reconnectTimeout) return;
    peer._reconnectTimeout = setTimeout(() => {
      peer._reconnectTimeout = null;
      if (!_peers[remoteSid] || !_peers[remoteSid].reconnecting) return;
      _syncLog(`reconnect timeout for ${remoteSid} after ${peer._reconnectAttempts || 1} attempts`);
      hardDisconnectPeer(remoteSid);
    }, 45000);
  };

  const attemptReconnect = async (remoteSid, attempt = 1) => {
    const peer = _peers[remoteSid];
    if (!peer || !peer.reconnecting) return;
    peer._reconnectAttempts = attempt;
    if (peer._reconnectAttemptTimer) {
      clearTimeout(peer._reconnectAttemptTimer);
      peer._reconnectAttemptTimer = null;
    }
    if (peer._reconnectRetryDelayTimer) {
      clearTimeout(peer._reconnectRetryDelayTimer);
      peer._reconnectRetryDelayTimer = null;
    }

    _syncLog(`initiating reconnect to ${remoteSid} (attempt ${attempt}/${_MAX_RECONNECT_ATTEMPTS})`);
    const known = _knownPlayers[remoteSid];
    const name = known ? known.playerName : `P${(peer.slot ?? 0) + 1}`;
    setStatus(`${name} disconnected — reconnecting (attempt ${attempt})...`);

    // A retry's attempt was named when the retry was decided (retryOrGiveUp).
    const reserved = attempt > 1 ? peer._knNextAttempt : null;
    const attemptId = reserved ?? _nextAttemptId(peer.slot, remoteSid);
    peer._knNextAttempt = null;
    const peerGuard = (p) => _peers[remoteSid] === p;
    KNShared.resetPeerConnection(peer, _getIceServers(), remoteSid, _signalSocket, peerGuard);
    const attemptPc = peer.pc;
    attemptPc._knAttempt = attemptId;
    peer.ready = false;

    let attemptSettled = false;
    const retryOrGiveUp = () => {
      if (attemptSettled) return;
      attemptSettled = true;
      if (peer._reconnectAttemptTimer) {
        clearTimeout(peer._reconnectAttemptTimer);
        peer._reconnectAttemptTimer = null;
      }
      if (!_peers[remoteSid] || !_peers[remoteSid].reconnecting) return;
      if (attempt < _MAX_RECONNECT_ATTEMPTS) {
        _syncLog(`reconnect attempt ${attempt} failed — retrying in ${_RECONNECT_RETRY_DELAY}ms`);
        setStatus(`${name} disconnected — retry in ${Math.round(_RECONNECT_RETRY_DELAY / 1000)}s...`);
        const next = _nextAttemptId(peer.slot, remoteSid);
        peer._knNextAttempt = next;
        if (peer._reconnectRetryDelayTimer) clearTimeout(peer._reconnectRetryDelayTimer);
        peer._reconnectRetryDelayTimer = setTimeout(() => {
          peer._reconnectRetryDelayTimer = null;
          attemptReconnect(remoteSid, attempt + 1);
        }, _RECONNECT_RETRY_DELAY);
      } else {
        _syncLog(`reconnect failed after ${_MAX_RECONNECT_ATTEMPTS} attempts — hard disconnect ${remoteSid}`);
        hardDisconnectPeer(remoteSid);
      }
    };

    // Timeout: if this attempt doesn't reach 'connected' in time, retry
    peer._reconnectAttemptTimer = setTimeout(() => {
      peer._reconnectAttemptTimer = null;
      if (_peers[remoteSid] !== peer || peer.pc !== attemptPc) return;
      const state = attemptPc.connectionState;
      if (state !== 'connected') {
        _syncLog(`reconnect attempt ${attempt} timeout (state=${state}) for ${remoteSid}`);
        retryOrGiveUp();
      }
    }, _RECONNECT_ATTEMPT_TIMEOUT);
    attachConnectionStateHandler(remoteSid, peer, {
      label: 'reconnect peer',
      attempt,
      onReconnectFailed: retryOrGiveUp,
    });

    // Create new DCs and send offer with reconnect flag
    createOutgoingPeerChannels(remoteSid, peer);

    try {
      const offer = await attemptPc.createOffer();
      if (!_ownsPeerConnection(remoteSid, peer, attemptPc)) return;
      await attemptPc.setLocalDescription(offer);
      if (!_ownsPeerConnection(remoteSid, peer, attemptPc)) return;
      _signalSocket.emit('webrtc-signal', {
        target: remoteSid,
        offer: attemptPc.localDescription,
        reconnect: true,
        attemptId,
      });
    } catch (err) {
      if (!_ownsPeerConnection(remoteSid, peer, attemptPc)) return;
      _syncLog(`reconnect offer failed (attempt ${attempt}): ${err}`);
      retryOrGiveUp();
    }
  };

  // -- Helper: get active player peers ---------------------------------------

  // All connected player peers (for sending input to)
  const getActivePeers = () =>
    Object.entries(_peers)
      .filter(
        ([sid, p]) =>
          p.slot !== null &&
          p.slot !== undefined &&
          p.dc &&
          p.dc.readyState === 'open' &&
          !_isPeerPendingLateJoin(sid, p),
      )
      .map(([, p]) => p);

  // Wait for all active peers that have started sending input.
  // During the boot grace window (first BOOT_GRACE_FRAMES), also include
  // peers with open DCs that haven't sent their first input yet — this
  // stalls the host at frame DELAY_FRAMES instead of letting it race ahead
  // with fabricated zeros, which would seed hash divergence from frame 0.
  // After the grace window, unstarted peers are excluded so a slow/missing
  // peer doesn't stall an established game (normal late-join behavior).
  // Uses _peerInputStarted (persistent flag) instead of checking buffer
  // length — prevents peers from dropping out when their buffer is
  // momentarily empty between frames (causes 3+ player desync).
  const getInputPeers = () => {
    if (_activeRoster) {
      // Roster mode: return one peer per roster slot (excluding self).
      // Deduplicate by slot — if zombie peers survive, prefer the one with
      // an open DataChannel. Peers may have dead DCs — the stall/fabrication
      // path handles that.
      const bySlot = new Map();
      for (const [sid, p] of Object.entries(_peers)) {
        if (p.slot === null || p.slot === undefined) continue;
        if (_isPeerPendingLateJoin(sid, p)) continue;
        if (!_activeRoster.has(p.slot)) continue;
        const admission = _admissionInputFloor(p.slot);
        if (
          _isLateJoinActivationGrace(p.slot) &&
          !_peerInputStarted[p.slot] &&
          (admission === 0 || _frameNum - DELAY_FRAMES < admission)
        )
          continue;
        const existing = bySlot.get(p.slot);
        if (!existing || (p.dc?.readyState === 'open' && existing.dc?.readyState !== 'open')) {
          bySlot.set(p.slot, p);
        }
      }
      return [...bySlot.values()];
    }
    // Legacy mode (pre-roster): original behavior
    return getActivePeers().filter((p) => {
      if (p.reconnecting) return false;
      if (_peerInputStarted[p.slot]) return true;
      // Boot grace: include connected peers before their first input arrives
      return _frameNum < BOOT_GRACE_FRAMES;
    });
  };

  const _keptSlotStallPeers = (peers) => {
    if (!_keptSlotFirstInputAt.size) return peers;
    const stalled = peers.slice();
    for (const slot of _keptSlotFirstInputAt.keys())
      if ((!_activeRoster || _activeRoster.has(slot)) && !peers.some((p) => p.slot === slot)) stalled.push({ slot });
    return stalled;
  };

  const _setPacingPhantom = (slot) => {
    _peerPhantom[slot] = true;
    _corePhantomHistory.add(slot);
  };
  const markPeerPhantomForStallTimeout = (slot, reason, detail = '') => {
    if (slot === null || slot === undefined || _peerPhantom[slot]) return;
    _setPacingPhantom(slot);
    const suffix = detail ? ` ${detail}` : '';
    _syncLog(`PEER-PHANTOM slot=${slot} reason=${reason}${suffix}`);
    window.dispatchEvent(new CustomEvent('kn-peer-phantom', { detail: { slot, matchId: _config?.matchId } }));
  };

  // Every AudioContext the core's OpenAL layer currently holds. Shared by
  // the boot-audio-stall watchdog below and by stop()'s stand-in-clock
  // teardown further down the file (outside startGameSequence's scope).
  const coreAlAudioCtxs = () =>
    Object.values(window.EJS_emulator?.gameManager?.Module?.AL?.contexts || {})
      .map((c) => c?.audioCtx)
      .filter(Boolean);
  // Boot-audio-stall recovery (I1, #63/#65 follow-up): Emscripten's OpenAL
  // layer decides a queued buffer is "processed" solely from
  // audioCtx.currentTime (AL.updateSourceTime in the patched core — see
  // mupen64plus_next_libretro.js). When the core's own AudioContext isn't
  // running (Safari withholds it until a trusted gesture), currentTime is
  // frozen and retro_sleep spins forever in al_get_buffer() waiting for it
  // to advance. A wall-clock stand-in unblocks that wait without a tap.
  // Left installed for the rest of THIS rollback game: boot audio is
  // discarded (kn_deterministic_mode bypasses OpenAL writes during
  // gameplay, and rollback suspends this OpenAL context outright — see
  // "killed OpenAL audio system" below), so the real clock is never needed
  // again while rollback owns the core. removeStandInAudioClock() below
  // undoes it in stop() — the same context can come back to life for a
  // later streaming game in this tab (play.js wakeEmulator), and by then
  // the stand-in is minutes stale, which would silence audio instead of
  // unblocking it.
  const installStandInAudioClock = (ctx) => {
    if (ctx.__knStandInAudioClock) return;
    ctx.__knStandInAudioClock = true;
    const base = ctx.currentTime;
    const t0 = performance.now();
    Object.defineProperty(ctx, 'currentTime', {
      configurable: true,
      get: () => base + (performance.now() - t0) / 1000,
    });
  };
  // Reverses installStandInAudioClock() — called from stop() so a context
  // woken for a later game in this tab reads real time again.
  const removeStandInAudioClock = (ctx) => {
    if (!ctx.__knStandInAudioClock) return;
    delete ctx.currentTime;
    delete ctx.__knStandInAudioClock;
  };

  // -- Game start sequence ---------------------------------------------------

  // Minimum frames the emulator must run before we consider it ready.
  const MIN_BOOT_FRAMES = 120; // ~2 seconds at 60fps
  // Boot-audio-stall watchdog (I1): how long the boot frame count may sit
  // still before we suspect the core's OpenAL AudioContext isn't running
  // (retro_sleep spin in al_get_buffer waits on the audio clock — see #63).
  const BOOT_AUDIO_STALL_MS = 2000;

  const startGameSequence = () => {
    if (_phase >= PHASE_GAME_STARTED) return;
    _phase = PHASE_GAME_STARTED;
    _checkStateTransition();

    // P0-1 funnel: lockstep handshake complete, input exchange beginning.
    // This is the meaningful "the player can play now" signal.
    KNEvent('first_frame_rendered', '', { player_slot: _playerSlot ?? -1 });

    // Spectators: don't start emulator, don't enter manual mode
    if (_isSpectator) {
      setStatus('Spectating...');
      return;
    }

    let _bootPollCount = 0;
    let _bootGestureReceived = false;
    let _bootPollStartedAt = 0; // when polling began after the gesture; 0 = not yet
    // Boot-audio-stall tracking (I1): last observed boot frame count and
    // when it last changed, plus per-stall log/attempt flags.
    let _bootLastFrames = -1;
    let _bootFrameProgressAt = performance.now();
    let _bootAudioStallLogged = false; // non-audio BOOT-STALL logged once per stall
    let _bootAudioStallInstalled = false; // stand-in clock installed this stall

    // All players (host + guest) get a gesture prompt before boot.
    // This ensures the AudioContext is created fresh inside the click
    // handler — Safari suspends AudioContexts created outside a gesture
    // after ~10s, which caused the host's pre-created context to go stale.
    const showGesturePrompt = () => {
      const promptEl = document.getElementById('gesture-prompt');
      if (!promptEl) return;
      const returnBoot = !!_config?.resumeFromMatchId;
      const warm =
        returnBoot && _warmReturnMatch === _config.resumeFromMatchId && !!window.EJS_emulator?.gameManager?.Module;
      const label = promptEl.querySelector('.gesture-prompt-text');
      if (label) label.textContent = returnBoot ? 'Tap to resume the fight' : 'Tap to start';
      // AbortController so stop() can drop the click+touchend listeners
      // even when the user never gestures. Replaces the manual
      // removeEventListener pair below — abort() cleans both atomically.
      if (_bootGestureAbort) _bootGestureAbort.abort();
      _bootGestureAbort = new AbortController();
      let trial = null;
      const onPromptClick = () => {
        if (_bootGestureReceived) return;
        _bootGestureReceived = true;
        promptEl.classList.add('hidden');
        // Create gesture-unlocked AudioContexts for both EJS and lockstep.
        // On iOS, the gesture audio unlock expires after a few seconds.
        // If the WASM core takes >3s to download (slow connections), EJS
        // creates its AudioContext outside the gesture window → suspended
        // → Asyncify stalls at frame 6. We fix both problems here:
        //   1. Monkey-patch AudioContext so EJS gets a running context
        //   2. Pre-create _audioCtx for lockstep audio (stays running)
        //
        // BF3: if document is hidden when gesture fires, AudioContext.resume()
        // will throw NotAllowedError. We still create the contexts (they'll
        // be resumed by the BF6 visibilitychange handler when tab returns).
        const AC = window.AudioContext || window.webkitAudioContext;
        if (AC && !warm) {
          const _ejsCtx = trial ?? new AC();
          trial = null;
          _ejsCtx.resume().catch((e) => {
            _syncLog(`EJS AudioContext resume: ${e.name}: ${e.message}`);
            if (e.name === 'NotAllowedError') {
              _syncLog('BF3: gesture fired while hidden — audio will resume on tab return');
            }
          });
          // Pre-create the lockstep AudioContext at 44100Hz (N64 core rate).
          // iOS WKWebView may silently fail when AudioBufferSourceNode
          // buffers don't match the context's sample rate.
          // Stored as _kn_preloadedAudioCtx — KNAudio.init() picks it up.
          if (!window._kn_preloadedAudioCtx) {
            let _preCtx;
            try {
              _preCtx = new AC({ sampleRate: 44100 });
            } catch (_) {
              _preCtx = new AC(); // fallback to native rate
            }
            _preCtx.resume().catch((e) => {
              _syncLog(`lockstep AudioContext resume: ${e.name}: ${e.message}`);
            });
            // iOS FxiOS (WKWebView): ScriptProcessorNode → destination produces
            // no audible output even though samples flow and ctx reports running.
            // Route through <audio> element instead — iOS grants privileged audio
            // output to <audio>.play() called within a gesture. We set it up HERE
            // (in the gesture handler) so the .play() authorization persists.
            const gestDest = _preCtx.createMediaStreamDestination();
            const gestAudio = document.createElement('audio');
            gestAudio.srcObject = gestDest.stream;
            gestAudio.play().catch(() => {});
            window._kn_gestureAudioEl = gestAudio;
            window._kn_gestureAudioDest = gestDest;
            // Keep-alive: silent oscillator through the <audio> element so the
            // iOS audio session stays active until real audio takes over.
            const _keepAliveGain = _preCtx.createGain();
            _keepAliveGain.gain.value = 0;
            const _keepAliveOsc = _preCtx.createOscillator();
            _keepAliveOsc.connect(_keepAliveGain);
            _keepAliveGain.connect(gestDest);
            _keepAliveOsc.start();
            window._kn_keepAliveOsc = _keepAliveOsc;
            window._kn_preloadedAudioCtx = _preCtx;
            _syncLog(`lockstep AudioContext pre-created in gesture (rate: ${_preCtx.sampleRate})`);
          }
          const _RealAC = AC;
          const _RealWebkitAC = window.webkitAudioContext || _RealAC;
          let _hijacked = false;
          // CONSTRUCTOR — called with `new` by EmulatorJS. Must remain a
          // `function` declaration (arrow functions cannot be constructors).
          const _HijackAC = function () {
            if (!_hijacked) {
              _hijacked = true;
              // Restore original constructors
              if (window.AudioContext === _HijackAC) window.AudioContext = _RealAC;
              if (window.webkitAudioContext === _HijackAC) window.webkitAudioContext = _RealWebkitAC;
              _acHijackRestore = null;
              _syncLog('AudioContext hijack: returning gesture-unlocked context');
              return _ejsCtx;
            }
            return new _RealAC();
          };
          _HijackAC.prototype = _RealAC.prototype;
          _acHijackRestore = { real: _RealAC, realWebkit: _RealWebkitAC, hijack: _HijackAC };
          if (window.AudioContext) window.AudioContext = _HijackAC;
          if (window.webkitAudioContext) window.webkitAudioContext = _HijackAC;
        }
        // Start or wake EmulatorJS from the same gesture path every time.
        // Guests defer fresh EJS construction until here so a second ROM in
        // the same tab follows the same boot path as the first ROM.
        window.KNStartEmulatorBoot?.({ forceStartOnLoad: true });
        // Start emulator within gesture context so audio works. The local
        // 1P demo keeps ROMs hashless/in-memory, so don't infer vanilla SSB64
        // and apply standard GameShark codes to an unknown ROM.
        if (_config?.disableStandardCheats === true) {
          KNShared.waitForEmulator?.()?.catch?.((err) => {
            _syncLog(`demo boot wait failed: ${err?.message || err}`);
          });
          KNShared.clearCheats?.(false);
          KNShared.disableEJSInput?.('lockstep');
        } else {
          KNShared.bootWithCheats('lockstep');
        }
        setStatus('Loading emulator...');
        _syncLog(warm ? 'retained emulator resumed' : 'gesture received — emulator starting');
        _warmReturnMatch = null;
        if (_bootGestureAbort) {
          _bootGestureAbort.abort();
          _bootGestureAbort = null;
        }
      };
      if (warm) {
        // The previous fight already unlocked this emulator's audio. Wake it in place.
        onPromptClick();
        return;
      }
      _syncLog(`showing gesture prompt (slot=${_playerSlot})`);
      promptEl.classList.remove('hidden');
      if (returnBoot) {
        // A navigation can lose transient user activation. Only dismiss the tap
        // automatically when the new document actually has a running AudioContext.
        const AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) {
          onPromptClick();
          return;
        }
        try {
          trial = new AC();
          _bootGestureAbort.signal.addEventListener(
            'abort',
            () => {
              if (trial) {
                trial.close().catch(() => {});
                trial = null;
              }
            },
            { once: true },
          );
          trial
            .resume()
            .then(() => {
              if (trial?.state === 'running') onPromptClick();
            })
            .catch(() => {});
        } catch (_) {}
      }
      promptEl.addEventListener('click', onPromptClick, { signal: _bootGestureAbort.signal });
      promptEl.addEventListener('touchend', onPromptClick, { signal: _bootGestureAbort.signal });
    };

    if (window.EJS_gameUrl) {
      showGesturePrompt();
    } else {
      _syncLog('ROM not loaded yet, deferring gesture prompt');
      setStatus('Waiting for ROM...');
      _romWaitInterval = setInterval(() => {
        if (window.EJS_gameUrl) {
          clearInterval(_romWaitInterval);
          _romWaitInterval = null;
          showGesturePrompt();
        }
      }, 200);
    }

    const waitForEmu = () => {
      // Bail if the engine stopped before the user ever gestured —
      // without this, the "wait for gesture" branch keeps rescheduling
      // setTimeout(waitForEmu, 200) every 200ms after stop(). The 30s
      // poll-timeout below only fires once _bootGestureReceived flips.
      if (_phase === PHASE_IDLE || _phase === PHASE_STOPPED) return;
      // Wait for gesture before polling
      if (!_bootGestureReceived) {
        setTimeout(waitForEmu, 200);
        return;
      }

      // Terminal boot deadline (I1). A stalled boot gets 300 polls (~30s); one
      // whose frame count is still advancing is slow, not stuck, and keeps
      // waiting up to a hard cap. The rule is KNCore.bootTimedOut
      // (web/src/boot.ts).
      const bootNowMs = performance.now();
      if (!_bootPollStartedAt) _bootPollStartedAt = bootNowMs;
      const bootGaveUp = window.KNCore.bootTimedOut({
        polls: _bootPollCount,
        elapsedMs: bootNowMs - _bootPollStartedAt,
        sinceProgressMs: bootNowMs - _bootFrameProgressAt,
      });
      if (bootGaveUp) {
        _syncLog(`boot timed out after ${_bootPollCount} polls`);
        setStatus('Emulator failed to start — try reloading the page');
        _config?.onStatus?.('Emulator failed to start — try reloading');
        return;
      }

      const gm = window.EJS_emulator?.gameManager;
      if (!gm) {
        _bootPollCount++;
        if (_bootPollCount % 10 === 0) setStatus('Loading emulator...');
        setTimeout(waitForEmu, 100);
        return;
      }

      const mod = gm.Module;
      const hasFrameCount = typeof mod?._get_current_frame_count === 'function';
      const frames = hasFrameCount ? mod._get_current_frame_count() : 0;

      if (frames < MIN_BOOT_FRAMES) {
        const bootNow = performance.now();
        if (frames !== _bootLastFrames) {
          // Frames advanced (or this is the first poll) — the core isn't
          // stalled, so clear per-stall state.
          _bootLastFrames = frames;
          _bootFrameProgressAt = bootNow;
          _bootAudioStallLogged = false;
          _bootAudioStallInstalled = false;
        } else if (document.visibilityState === 'hidden') {
          // Tab is backgrounded: rAF is paused, so frames legitimately
          // stop — don't treat this as a boot-audio stall.
          _bootFrameProgressAt = bootNow;
        } else if (bootNow - _bootFrameProgressAt >= BOOT_AUDIO_STALL_MS) {
          // I1: boot frame count hasn't advanced for BOOT_AUDIO_STALL_MS.
          // Check whether a core OpenAL AudioContext is the reason — retro_sleep
          // spins in al_get_buffer() waiting on the audio clock to advance.
          const audioCtxs = coreAlAudioCtxs();
          // Exclude contexts that already have the stand-in clock — they'll
          // still report a non-running .state, but their currentTime is
          // advancing, so a further stall here has a different cause (or
          // the boot hasn't picked up the unblock yet); don't re-log the
          // "installed" message for them.
          const stuckCtxs = audioCtxs.filter(
            (c) => c.state !== 'running' && c.state !== 'closed' && !c.__knStandInAudioClock,
          );
          const states = audioCtxs.length > 0 ? audioCtxs.map((c) => c.state).join(',') : 'none';
          if (stuckCtxs.length === 0) {
            // Not an audio stall (or the stuck context already has a
            // stand-in clock) — log once for diagnostics and fall through
            // to the existing 300-poll (30s) timeout.
            if (!_bootAudioStallLogged) {
              _bootAudioStallLogged = true;
              _syncLog(`BOOT-STALL f=${frames} audio=${states}`);
            }
          } else if (!_bootAudioStallInstalled) {
            // resume() first (harmless — works when the context is merely
            // suspended, not blocked by browser gesture policy), then
            // install the stand-in clock regardless so boot continues even
            // when the browser withholds resume() until a trusted gesture.
            _bootAudioStallInstalled = true;
            for (const ctx of stuckCtxs) {
              ctx.resume().catch((e) => _syncLog(`BOOT-AUDIO-STALL resume failed: ${e.name}`));
              installStandInAudioClock(ctx);
            }
            _syncLog(`BOOT-AUDIO-STALL f=${frames} states=${states} — stand-in audio clock installed`);
            _bootFrameProgressAt = bootNow; // give the install its own stall window
          }
        }
        if (_bootPollCount++ % 5 === 0) {
          _syncLog(`boot slot=${_playerSlot} f=${frames}/${MIN_BOOT_FRAMES}`);
          setStatus(`Booting emulator... (${frames}/${MIN_BOOT_FRAMES})`);
        }
        // Stuck at frame 0: try clicking the EJS start button (may not have been
        // clicked by waitForEmulator if Module loaded before the button appeared)
        if (frames === 0 && _bootPollCount % 20 === 0) {
          const btn = document.querySelector('.ejs_start_button');
          if (btn) {
            _syncLog('boot stuck at f=0 — clicking EJS start button');
            btn.click();
          } else if (!hasFrameCount) {
            _syncLog('boot stuck at f=0 — _get_current_frame_count missing (stock core?)');
          }
        }
        setTimeout(waitForEmu, 100);
        return;
      }
      const rawSimulateInputForDiscovery = mod?._kn_netplay_simulate_input || mod?._simulate_input;
      const simulateInputForDiscovery = rawSimulateInputForDiscovery?.bind(mod);
      if (!simulateInputForDiscovery) {
        if (_bootPollCount++ % 5 === 0) setStatus('Booting emulator...');
        setTimeout(waitForEmu, 100);
        return;
      }

      const bootCanvasHealth = _diag.sampleCanvasHealth?.();
      if (bootCanvasHealth?.solidPale) {
        _syncLog(
          `CANVAS-BOOT-BLOCK solid pale/yellow before sync ` +
            `rgb=${bootCanvasHealth.meanR ?? '?'},${bootCanvasHealth.meanG ?? '?'},${bootCanvasHealth.meanB ?? '?'} ` +
            `bright=${bootCanvasHealth.brightness ?? '?'} stdev=${bootCanvasHealth.stdev ?? '?'} ` +
            `paleRatio=${bootCanvasHealth.paleRatio ?? '?'} yellowGreenRatio=${bootCanvasHealth.yellowGreenRatio ?? '?'}`,
        );
        const recovery = window.KNRecoverSolidCanvas?.({
          reason: 'lockstep-boot',
          health: bootCanvasHealth,
        });
        if (recovery) {
          _bootPollCount = 0;
          _bootPollStartedAt = 0;
          _bootGestureReceived = false;
          _bootLastFrames = -1;
          _bootFrameProgressAt = performance.now();
          _bootAudioStallLogged = false;
          _bootAudioStallInstalled = false;
          setStatus(`Renderer retry (${recovery.profile}) — tap to continue`);
          showGesturePrompt();
          setTimeout(waitForEmu, 200);
          return;
        }
        setStatus('Renderer failed to start — try reloading the page');
        _config?.onStatus?.('Renderer failed to start — try reloading');
        return;
      }

      // Auto-discover INPUT_BASE by calling _simulate_input and detecting the change
      if (simulateInputForDiscovery) {
        try {
          // Reset button 0 for player 0
          simulateInputForDiscovery(0, 0, 0);
          const scanEnd = Math.min(mod.HEAPU8.length, 4 * 1024 * 1024);
          const snap = new Uint8Array(mod.HEAPU8.buffer.slice(0, scanEnd));
          simulateInputForDiscovery(0, 0, 1);
          for (let si = 0; si < scanEnd; si++) {
            if (mod.HEAPU8[si] !== snap[si]) {
              INPUT_BASE = si;
              break;
            }
          }
          simulateInputForDiscovery(0, 0, 0);
          _syncLog(`INPUT_BASE auto-discovered: ${INPUT_BASE}`);

          // Discover per-player input base addresses (button 0 address for each player)
          // This replaces the old per-button scan which only covered player 0.
          const scanRange = 8 * 1024 * 1024; // 8MB scan window
          const scanLen = Math.min(mod.HEAPU8.length, scanRange);
          for (let pi = 0; pi < 4; pi++) {
            simulateInputForDiscovery(pi, 0, 0);
            const pSnap = new Uint8Array(mod.HEAPU8.buffer.slice(0, scanLen));
            simulateInputForDiscovery(pi, 0, 1);
            for (let psi = 0; psi < scanLen; psi++) {
              if (mod.HEAPU8[psi] !== pSnap[psi]) {
                _diag.playerAddrs[pi] = psi;
                break;
              }
            }
            simulateInputForDiscovery(pi, 0, 0);
          }
          _syncLog(`per-player input addrs: ${JSON.stringify(_diag.playerAddrs)}`);
        } catch (e) {
          _syncLog(`INPUT_BASE auto-discovery failed, using default: ${INPUT_BASE}`);
        }
      }

      // Pause immediately to prevent any more free frames
      mod.pauseMainLoop();
      _syncLog(`emulator ready (${frames} frames) — paused${_playerSlot === 0 ? ' (host)' : ' (guest)'}`);
      _applyControllerPresentMask('emulator-ready');

      // Set up key tracking now that ejs.controls is available
      _p1KeyMap = null; // force re-read from EJS controls
      setupKeyTracking();

      _phase = PHASE_EMU_READY;
      _checkStateTransition();
      _armStartLoadDeadline();
      hookVirtualGamepad();

      // On mobile: hide EJS's built-in virtual gamepad and use our custom one.
      // Our VirtualGamepad writes directly to KNState.touchInput which
      // readLocalInput() already reads — no hookVirtualGamepad needed for it.
      if (_config?.isMobile && !_isSpectator && window.VirtualGamepad) {
        const ejs2 = window.EJS_emulator;
        if (ejs2?.virtualGamepad) {
          ejs2.virtualGamepad.style.display = 'none';
          ejs2.touch = false;
          window._kn_ejsTouchDisabled = true; // prevent enableMobileTouch() from re-showing it
        }
        // Start with the EmulatorJS toolbar closed.
        if (ejs2?.elements?.menu) {
          ejs2.elements.menu.classList.add('ejs_menu_bar_hidden');
        }
        // VirtualGamepad.init() is called from play.js before bootEmulator() for
        // the normal ROM path — prevents canvas resize when #game shrinks after EJS
        // attaches its ResizeObserver. For the ROM-sharing path (ROM arrives after
        // game-started, so bootEmulator() is called directly from afterRomTransferComplete
        // without going through initEngine() again), init() must run here as a fallback.
        // The idempotent guard in init() makes double-calling harmless.
        VirtualGamepad.init();
        if (window.GamepadManager?.hasGamepad(_playerSlot)) VirtualGamepad.setVisible(false);
      }

      // Late join: request state from host instead of normal sync flow.
      // Also trigger if host is already in the lockstep loop (ROM sharing case:
      // player was in room at game start but emulator booted late due to ROM transfer).
      // _lastRemoteFrame > 0 means we've received actual game input = host is running.
      const hostAlreadyRunning = _lastRemoteFrame > 0;
      if ((_lateJoin || hostAlreadyRunning) && _playerSlot !== 0) {
        _syncLog(`using late-join path (lateJoin=${_lateJoin}, hostRunning=${hostAlreadyRunning})`);
        _beginLateJoinWait();
        return; // handleLateJoinState() or _joinTheStart() will resume from here
      }

      // Notify all connected peers
      for (const p of Object.values(_peers)) {
        if (p.dc && p.dc.readyState === 'open') {
          try {
            p.dc.send('emu-ready');
          } catch (_) {}
        }
      }

      checkAllEmuReady();
    };
    waitForEmu();
  };

  // A page can reach the ready phase without passing its own all-loaded
  // check (the host's state arrives first, or a sync that timed out is
  // completed by a late state). The players it knows at that moment are the
  // ones it starts with; without this record a newcomer would be counted by
  // the ready barrier after all.
  const _recordStartCohortIfMissing = (reason) => {
    if (_startCohortSlots) return;
    _startCohortSlots = new Set();
    for (const [peerSid, p] of Object.entries(_peers)) {
      if (p.slot === null || p.slot === undefined) continue;
      if (_isPeerPendingLateJoin(peerSid, p)) continue;
      _startCohortSlots.add(p.slot);
    }
    _syncLog(`start cohort: slots=[${[..._startCohortSlots].join(',')}] reason=${reason}`);
  };

  const checkAllEmuReady = () => {
    if (_phase < PHASE_EMU_READY) return;
    if (_isSpectator) return;
    if (_phase === PHASE_RUNNING) return;
    if (_awaitingLateJoinState) return; // late-join path active — don't use normal sync

    // A guest goes on only with its channel to the host open: counting only
    // the players left, it would sync and run a match of its own.
    if (!window.KNCore.startGroup.startHasItsHost(_playerSlot === 0, _hostChannelOpen())) {
      setStatus('Waiting for the host...');
      return;
    }

    // Wait for every player peer in the start group to be emu-ready. Not the
    // players held as late joiners, as checkAllLockstepReady: a player left
    // out of the start never loads into it (specs/start_group.qnt), and
    // waiting for it held the match unstarted.
    const playerPeers = _startGroupPeers().map(([, p]) => p);

    const readyPeers = playerPeers.filter((p) => p.emuReady);
    const notReady = playerPeers.filter((p) => !p.emuReady);

    if (notReady.length > 0) {
      // Show who we're waiting for
      const waiting = notReady.map((p) => {
        const known = _knownPlayers[Object.keys(_peers).find((sid) => _peers[sid] === p)];
        return known ? known.playerName : `P${p.slot + 1}`;
      });
      setStatus(`Waiting for ${waiting.join(', ')} to load... (${readyPeers.length}/${playerPeers.length})`);
      return;
    }

    if (_phase >= PHASE_SYNCING) return; // guard against re-entrant calls
    _phase = PHASE_SYNCING;
    // Everyone loaded at this moment starts the match together, including a
    // player who was held as a late joiner by an earlier sync that timed out.
    _startCohortSlots = new Set(playerPeers.map((p) => p.slot));
    for (const [peerSid, p] of Object.entries(_peers)) {
      if (_startCohortSlots.has(p.slot)) _clearPendingLateJoinPeer(peerSid, p.slot, 'in the start cohort');
    }
    _syncLog(`start cohort: slots=[${[..._startCohortSlots].join(',')}] reason=all-loaded`);

    _syncLog(`${readyPeers.length + 1} emulators ready -- syncing initial state`);
    setStatus('Syncing...');

    if (_isSyntheticOnlyInitialSyncSkip()) {
      _syncLog('synthetic demo: skipping initial state sync');
      _clearInputsForNewMatch('synthetic-sync-skip');
      _phase = PHASE_LOCKSTEP_READY;
      if (_rttComplete) broadcastLockstepReady();
      checkAllLockstepReady();
      return;
    }

    if (_config?.resumeFromMatchId) {
      if (_playerSlot === 0) _sendMatchSave();
      return;
    }

    // Try cached state first — eliminates host/guest asymmetry.
    // All players (including host) fetch the same cached state.
    const romHash = _config?.romHash;
    if (romHash) {
      fetchCachedState(romHash);
    } else if (_playerSlot === 0) {
      // No ROM hash — fall back to host capture
      sendInitialState();
    }
    // Guests without ROM hash: wait for save state via handleSaveStateMsg

    // Timeout: on a guest, if sync hasn't completed, reset sync state so a
    // reconnecting peer can re-trigger the sync flow instead of getting stuck.
    // The host's word (`left-out:`, its lockstep-ready) moves it on from there.
    // Capture _sessionId so the timer is invalidated if stop()/init() runs.
    const sid = _sessionId;
    const syncTimeoutMs = _isSmashRemix() ? INITIAL_SMASH_TITLE_TIMEOUT_MS + 30000 : 30000;
    setTimeout(() => {
      if (_coreFatalError) return;
      if (sid !== _sessionId) return; // stale timer from previous session
      if (_phase === PHASE_RUNNING || _phase < PHASE_EMU_READY) return;
      // One sync per start on the host (specs/start_group.qnt, ONE_SYNC). A
      // page says lockstep-ready once and takes the first state it is sent:
      // back at the emu-ready wait, the host's barrier waited for ever for a
      // player that had said it (or, had the word been kept, that player
      // started from the first state and the host from the second). A player
      // still behind is the load deadline's to leave out; it joins late, from
      // the running state.
      if (_playerSlot === 0) {
        _syncLog(`SYNC-TIMEOUT phase=${_phase}: one sync per start; the load deadline decides who is behind`);
        return;
      }
      setStatus('Sync timed out — waiting for reconnect...');
      _config?.onToast?.('Sync stalled — waiting for peer to reconnect');
      _phase = PHASE_EMU_READY; // allow sync retry
      _lockstepReadyPeers = {};
      _startCohortSlots = null;
    }, syncTimeoutMs);
  };

  // I1 deadline for START-WAIT-RTT: a DC that closes mid-measurement never completes, so finish RTT anyway.
  // Only peers that finished all 22 pings contribute samples; with none, delay falls back to the preference.
  const START_WAIT_RTT_MS = 5000;
  let _startWaitRttTimer = null;
  const _clearStartWaitRttTimer = () => {
    if (_startWaitRttTimer) clearTimeout(_startWaitRttTimer);
    _startWaitRttTimer = null;
  };

  const checkAllLockstepReady = () => {
    if (_coreFatalError) return; // a dead core cannot enter the start sequence
    if (_phase < PHASE_LOCKSTEP_READY) return;
    if (_phase === PHASE_RUNNING) return;
    // The host is ready: every player now waits on its state, a fresh window.
    if (_playerSlot === 0 && !_hostReadyAt) _hostReadyAt = performance.now();

    // Check that at least 1 player peer is lockstep-ready
    // Not the players held as late joiners: they joined after the initial
    // sync began, were never sent its state and cannot become ready. Waiting
    // for them left the match unstarted and their state request unanswered.
    if (!window.KNCore.startGroup.startHasItsHost(_playerSlot === 0, _hostChannelOpen())) {
      setStatus('Waiting for the host...');
      return;
    }
    const playerPeerSids = _startGroupPeers().map(([sid]) => sid);
    const soloMode = playerPeerSids.length === 0;
    const readyCount = playerPeerSids.filter((sid) => _lockstepReadyPeers[sid]).length;
    const syntheticOnlyDemo = _isSyntheticOnlyInitialSyncSkip();
    // Starting before announcing readiness lets this peer run ahead and send first inputs too early.
    if (!_rttComplete && !soloMode && !syntheticOnlyDemo) {
      if (!_startWaitRttLogged) {
        _startWaitRttLogged = true;
        _syncLog(`START-WAIT-RTT peers=${playerPeerSids.length} complete=${_rttPeersComplete}/${_rttPeersTotal}`);
        const sid = _sessionId;
        _startWaitRttTimer = setTimeout(() => {
          _startWaitRttTimer = null;
          // No phase-floor guard: the sync timeout can drop back to EMU_READY and this timer never re-arms.
          // Finishing early is harmless; re-entering LOCKSTEP_READY broadcasts once _rttComplete is set.
          if (sid !== _sessionId || _rttComplete || _phase >= PHASE_RUNNING) return;
          _syncLog(
            `START-WAIT-RTT-TIMEOUT complete=${_rttPeersComplete}/${_rttPeersTotal} samples=${_rttSamples.length}`,
          );
          _finishRttMeasurement('start-wait-timeout');
        }, START_WAIT_RTT_MS);
      }
      return;
    }

    if (readyCount < playerPeerSids.length) return;

    const localCaps = _localRollbackCaps();
    for (const sid of playerPeerSids) {
      const p = _peers[sid];
      if (p?.synthetic === true) continue;
      const peerCaps = p?.rollbackCaps || {};
      const peerRdpReplaySkip = !!peerCaps.rdpReplaySkip;
      if (peerRdpReplaySkip !== localCaps.rdpReplaySkip) {
        _syncLog(
          `CORE-CAP-MISMATCH sid=${sid} localRdpReplaySkip=${localCaps.rdpReplaySkip ? 1 : 0} ` +
            `peerRdpReplaySkip=${peerRdpReplaySkip ? 1 : 0} — refusing rollback start`,
        );
        setStatus('Core version mismatch -- reload both players');
        _config?.onToast?.('Core version mismatch -- reload both players');
        return;
      }
      const peerTrueRollback = !!peerCaps.trueRollback;
      if (peerTrueRollback !== localCaps.trueRollback) {
        _syncLog(
          `CORE-CAP-MISMATCH sid=${sid} localTrueRollback=${localCaps.trueRollback ? 1 : 0} ` +
            `peerTrueRollback=${peerTrueRollback ? 1 : 0} — refusing rollback start`,
        );
        setStatus('Core version mismatch -- reload both players');
        _config?.onToast?.('Core version mismatch -- reload both players');
        return;
      }
      if ((peerCaps.inputModel ?? 1) !== localCaps.inputModel) {
        _syncLog(
          `CORE-CAP-MISMATCH sid=${sid} localInputModel=${localCaps.inputModel} ` +
            `peerInputModel=${peerCaps.inputModel ?? 1} — refusing rollback start`,
        );
        setStatus('Core version mismatch -- reload both players');
        _config?.onToast?.('Core version mismatch -- reload both players');
        return;
      }
      const peerStateBackend = peerCaps.stateBackend || 'retro';
      if (peerStateBackend !== localCaps.stateBackend) {
        _syncLog(
          `CORE-CAP-MISMATCH sid=${sid} localStateBackend=${localCaps.stateBackend} ` +
            `peerStateBackend=${peerStateBackend} — refusing rollback start`,
        );
        setStatus('Core version mismatch -- reload both players');
        _config?.onToast?.('Core version mismatch -- reload both players');
        return;
      }
      if (
        !_config?.resumeFromMatchId &&
        localCaps.trueRollback &&
        (!localCaps.startupDrain || peerCaps.startupDrain !== true)
      ) {
        _syncLog(
          `CORE-CAP-MISMATCH sid=${sid} localStartupDrain=${Number(localCaps.startupDrain)} ` +
            `peerStartupDrain=${Number(peerCaps.startupDrain === true)} — refusing rollback start`,
        );
        setStatus('Core version mismatch -- reload both players');
        _config?.onToast?.('Core version mismatch -- reload both players');
        return;
      }
      // A tab from before rollback ran through the Remix menus keeps them in
      // lockstep; the two timelines would split at the first menu input.
      if (_isSmashRemix() && !peerCaps.remixMenuRollback) {
        _syncLog(`CORE-CAP-MISMATCH sid=${sid} peerRemixMenuRollback=0 — refusing rollback start`);
        setStatus('Version mismatch -- reload both players');
        _config?.onToast?.('Version mismatch -- reload both players');
        return;
      }
    }

    const gm = window.EJS_emulator?.gameManager;
    if (!gm) return;
    const mod = gm.Module;
    if (!_config?.resumeFromMatchId && !syntheticOnlyDemo && mod?.knWaitForManualSchedulerIdle) {
      // A suspended free-running frame can resume after scheduler takeover.
      enterManualMode();
      if (_initialCoreWait) return;
      const session = _sessionId;
      let wait;
      if (
        mod.knWaitForManualSchedulerIdle(() => {
          if (_initialCoreWait !== wait || session !== _sessionId) return;
          _initialCoreWait = null;
          wait.done();
          if (_phase !== PHASE_LOCKSTEP_READY || window.EJS_emulator?.gameManager?.Module !== mod) return;
          _syncLog('initial state: previous emulator frame finished');
          checkAllLockstepReady();
        })
      ) {
        wait = window.KNCore.startGroup.startDeadline({
          deadlineMs: INITIAL_CORE_WAIT_MS,
          onDeadline: () => {
            if (_initialCoreWait !== wait || session !== _sessionId) return;
            _initialCoreWait = null;
            if (_phase === PHASE_LOCKSTEP_READY) _stopAtStart('core', { pendingInitialFrame: true });
          },
        });
        _initialCoreWait = wait;
        _syncLog('initial state: waiting for the previous emulator frame');
        return;
      }
    }

    // The host broadcasts the largest delay among the players starting.
    // A fixed choice takes the place of the RTT estimate for its player.
    const hasRollback = !!window.EJS_emulator?.gameManager?.Module?._kn_pre_tick;
    const fixedDelay = window.getFixedDelayPreference?.();
    let ownDelay;
    if (soloMode) {
      ownDelay = 0;
      _syncLog('solo delay: no player peers, effective delay=0');
    } else if (fixedDelay !== undefined) {
      ownDelay = fixedDelay;
    } else if (hasRollback && _rttMedian > 0) {
      // Delay is input lag every player feels (all inputs apply at
      // frame + delay), so keep it small and let rollback absorb up to
      // RB_ROLLBACK_BUDGET_FRAMES of network lateness. The previous formula
      // sized delay to the whole one-way trip plus jitter (8-12 frames at
      // typical RTTs), which avoided rollbacks at the cost of lag.
      const lockstep = _delayIsLockstep();
      const s = _rttStats(_rttSamples);
      ownDelay = _delayFromRttSamples(_rttSamples, lockstep);
      _syncLog(
        `rollback delay: RTT=${s.median.toFixed(1)}ms jitter=${s.jitter.toFixed(1)}ms ` +
          `IQR=[${s.q1.toFixed(1)},${s.q3.toFixed(1)}] samples=${s.n} ` +
          `mode=${lockstep ? 'lockstep' : 'rollback'} budget=${lockstep ? 0 : RB_ROLLBACK_BUDGET_FRAMES}f -> ${ownDelay}f`,
      );
    } else {
      ownDelay = window.getDelayPreference ? window.getDelayPreference() : DEFAULT_DELAY_FRAMES;
    }
    if (hasRollback && !soloMode) ownDelay = clampRollbackDelay(ownDelay);
    let maxDelay = ownDelay;
    if (hasRollback && !soloMode) {
      for (const sid of playerPeerSids) {
        const peer = _peers[sid];
        const peerDelay = peer?.fixedDelay ?? _delayFromRttSamples(peer?.rttSamples, _delayIsLockstep());
        if (peerDelay != null && peerDelay > maxDelay) maxDelay = peerDelay;
      }
    } else if (!soloMode) {
      for (const p of Object.values(_peers)) {
        if (p.delayValue && p.delayValue > maxDelay) maxDelay = p.delayValue;
      }
    }
    maxDelay = window.KNCore.delayAtStart(_savedGame?.delay ?? -1, maxDelay);
    DELAY_FRAMES = maxDelay;
    if (window.showEffectiveDelay) window.showEffectiveDelay(ownDelay, maxDelay);
    _syncLog(`delay negotiated: own=${ownDelay} effective=${maxDelay}${hasRollback ? ' (rollback)' : ''}`);

    // Host broadcasts effective delay so all players use the same value.
    // Independent calculation can disagree due to asymmetric RTT/jitter.
    if (_playerSlot === 0) {
      const transportOverride = _isLocalDev ? window._knTransportOverride : undefined;
      const lobbyTransport = _config?.dualInputEnabled === true ? 'dual' : 'reliable';
      const transportMode = ['reliable', 'unreliable', 'dual'].includes(transportOverride)
        ? transportOverride
        : lobbyTransport;
      _rbTransport = transportMode;
      for (const p of Object.values(_peers)) {
        if (p.dc?.readyState === 'open') {
          try {
            p.dc.send(`rb-delay:${maxDelay}`);
            _sendInputTransport(p.dc, transportMode);
          } catch (_) {}
        }
      }
      _syncLog(`rb-transport: host broadcast=${transportMode}`);

      if (_delayShadow?.enabled && hasRollback && !soloMode && !_delayIsLockstep()) {
        try {
          _delayShadow.observe({
            autoFrames: maxDelay,
            protectedStart:
              (_savedGame?.delay ?? -1) >= 0 ||
              fixedDelay !== undefined ||
              playerPeerSids.some((sid) => _peers[sid]?.fixedDelay != null),
            peerSamples: playerPeerSids.map((sid) => _peers[sid]?.rttSamples ?? []),
          });
        } catch {
          _delayShadow.clear();
        }
      }
    }

    _syncLog(`${readyCount + 1} players lockstep-ready -- GO`);

    if (_config?.resumeFromMatchId) {
      if (!_savedGame || !_saveMembersPresent(_savedGame.scope)) return _returnFailed('Original players unavailable');
      enterManualMode();
      _lockstepStartStateKind = 'kn-sync';
      _frameNum = 0;
      startLockstep();
      return;
    }

    if (_isSyntheticOnlyInitialSyncSkip()) {
      enterManualMode();
      _lockstepStartStateKind = 'live';
      _guestStateBytes = null;
      _guestStateKind = 'savestate';
      _guestStateHiddenWords = null;
      _guestStateAudioFifo = null;
      _guestStateHle = null;
      _guestStateSaveRam = null;
      _guestStateCapturedLocally = false;
      _syncLog('synthetic demo: starting from live boot state (no state capture/load)');
      if (_config?.disableStandardCheats === true) {
        KNShared.clearCheats(false);
        _syncLog('standard cheats disabled by config');
      }
      _frameNum = 0;
      startLockstep();
      return;
    }

    // If no state bytes (host fallback), host uses its own state.
    // Guests MUST have received the host's state — using their own would cause
    // RNG divergence (different boot timing → different CP0_COUNT → different random).
    if (!_guestStateBytes) {
      if (_playerSlot === 0) {
        _guestStateBytes = gm.getState();
        _guestStateKind = 'savestate';
        _guestStateHiddenWords = null;
        _guestStateAudioFifo = null;
        _guestStateHle = null;
        _guestStateSaveRam = null;
        _guestStateCapturedLocally = false;
        _syncLog('host using own state (authoritative)');
      } else {
        _syncLog('FATAL: guest has no state from host — cannot start lockstep deterministically');
        setStatus('Sync failed — no state from host');
        _config?.onToast?.('Sync failed — try restarting the game');
        return;
      }
    }

    // Enter manual mode FIRST — stop free frames before any state load.
    // Previously, free frames could run between getState/loadState/enterManualMode,
    // advancing emulator state and causing intermittent boot desync.
    enterManualMode();

    // Soft-reset the core for vanilla savestate startup only. Smash Remix
    // startup uses either a host live kn-sync snapshot or a title savestate
    // plus hidden-state sidecar; resetting first can leave unsaved scheduler
    // internals in reset shape while RDRAM/CPU are from the title screen.
    const readyMod = gm.Module;
    const isKnSyncInitialState = _guestStateKind === 'kn-sync';
    _lockstepStartStateKind = isKnSyncInitialState ? 'kn-sync' : 'savestate';
    const hasLocalKnSyncCapture = isKnSyncInitialState && _guestStateCapturedLocally;
    if (!_isSmashRemix() && !isKnSyncInitialState && readyMod?._retro_reset) {
      readyMod._retro_reset();
      _syncLog('core soft-reset before state load');
    } else if (_isSmashRemix()) {
      _syncLog(`core soft-reset skipped for Remix initial state kind=${_guestStateKind}`);
    }

    // Load state synchronously at the manual start boundary. Remix prefers
    // kn_sync_write because it carries CPU/peripheral/event-queue state that
    // the libretro savestate path has historically under-specified for startup.
    //
    // Host runs the IDENTICAL restore stack as guest (kn_sync_write of its own
    // captured bytes + HLE + hidden state + audio FIFO + cleanup). Even
    // though the emulator was paused since capture, the restore path has
    // side effects the host's runtime hasn't been through (TLB rebuild, JIT
    // invalidate, full event-queue normalize). Skipping them on host meant
    // host and guest started lockstep from subtly different states —
    // visible later as different "Random!" character/stage selections
    // because the SSB Remix RNG advances differently from non-identical
    // event-queue/cycle-count starting points.
    if (isKnSyncInitialState) {
      const stagePrefix = hasLocalKnSyncCapture ? 'host' : 'guest';
      // PUCFCIB8 (2026-04-29): host hung silently between pre-knsync-write
      // and post-knsync-write with no diagnostic. Wrap each stage so a throw
      // surfaces a labeled log instead of an uncaught exception that strands
      // the lockstep flow until the 80s sync watchdog fires.
      let kStage = 'pre-knsync';
      try {
        _logAudioDump(readyMod, `${stagePrefix}:pre-knsync-write`);
        kStage = 'kn_sync_write';
        if (!loadKnSyncStateAtStartBoundary(gm, _guestStateBytes, 'initial-sync-load')) {
          _syncLog('FATAL: kn-sync initial state but kn_sync_write failed');
          setStatus('Sync failed — incompatible core state');
          _config?.onToast?.('Sync failed — restart with the same core build');
          return;
        }
        kStage = 'post-write-dump';
        _checkAiInvariant(readyMod, 4);
        _logAudioDump(readyMod, `${stagePrefix}:post-knsync-write`);
        kStage = 'restore-hle';
        if (_restoreHleState(readyMod, _guestStateHle, 'initial-sync-load'))
          _syncLog(`initial-sync-load: restored HLE (${_guestStateHle.length} bytes)`);
        kStage = 'restore-hidden';
        _restoreHiddenStateWords(readyMod, _guestStateHiddenWords, 'initial-sync-load');
        kStage = 'restore-audio-fifo';
        _restoreAudioFifoState(readyMod, _guestStateAudioFifo, 'initial-sync-load');
        kStage = 'post-fifo-dump';
        _logAudioDump(readyMod, `${stagePrefix}:post-fifo-restore`);
        if (_isSmashRemix()) {
          kStage = 'post-state-cleanup';
          _postStateLoadCleanup(readyMod, 'initial-sync-load');
          _checkAiInvariant(readyMod, 5);
          kStage = 'post-cleanup-dump';
          _logAudioDump(readyMod, `${stagePrefix}:post-cleanup`);
          _syncLog(
            `initial-sync-load: Remix kn-sync state loaded with hidden state + C cleanup ` +
              `(${hasLocalKnSyncCapture ? 'host self-restore' : 'guest from-host'})`,
          );
        }
      } catch (e) {
        _syncLog(
          `KN-SYNC-RESTORE-THREW prefix=${stagePrefix} stage=${kStage} ` + `${e?.name || 'Error'}: ${e?.message || e}`,
        );
        console.error('[lockstep] kn-sync restore stack threw:', e);
        setStatus('Sync failed — restore stack threw');
        _config?.onToast?.('Sync failed — restart the match');
        return;
      }
    } else {
      loadStateAtStartBoundary(gm, _guestStateBytes, 'initial-sync-load', _isSmashRemix() ? 1 : 2);
      _restoreHiddenStateWords(readyMod, _guestStateHiddenWords, 'initial-sync-load');
      _restoreAudioFifoState(readyMod, _guestStateAudioFifo, 'initial-sync-load');
      _postStateLoadCleanup(readyMod, 'initial-sync-load');
    }
    // After the state load so nothing in it can overwrite the host's save.
    if (_guestStateSaveRam && _writeSaveRam(readyMod, _guestStateSaveRam, 'initial-sync-load')) {
      _syncLog(`initial-sync-load: host save RAM applied (${_guestStateSaveRam.length} bytes)`);
    }
    _guestStateBytes = null;
    _guestStateKind = 'savestate';
    _guestStateHiddenWords = null;
    _guestStateAudioFifo = null;
    _guestStateHle = null;
    _guestStateSaveRam = null;
    _guestStateCapturedLocally = false;
    _syncLog(`state loaded (manual mode, kind=${isKnSyncInitialState ? 'kn-sync' : 'savestate'})`);

    // Re-apply cheats after state load. _retro_reset() and loadState() can
    // clear the cheat table, so cheats applied during boot may be lost.
    // Only for vanilla SSB64 — Smash Remix and hashless demos opt out.
    if (_config?.disableStandardCheats === true) {
      KNShared.clearCheats(false);
      _syncLog('standard cheats disabled by config');
    } else if (!_isSmashRemix()) {
      KNShared.applyStandardCheats(KNShared.SSB64_ONLINE_CHEATS);
    } else {
      // Clear any stale cheats from a previous game in the same tab.
      // The EJS cheat table persists across game restarts — SSB64 cheats
      // set by the old ungated path corrupt Smash Remix (e.g. "Timer On").
      KNShared.clearCheats(false);
      _syncLog('cleared stale cheats (Smash Remix)');
    }

    // Both sides reset and start true lockstep sync
    // (Warmup removed — deterministic timing patch makes it unnecessary)
    _frameNum = 0;
    startLockstep(true);
  };

  let _cacheAttempted = false;

  // ── Client-side boot state cache (IndexedDB) ──────────────────────
  // Caches the ~16MB boot savestate locally per ROM hash so repeat games
  // skip the 20s server transfer entirely. Both host and guest check IDB
  // first; on hit, no network transfer is needed.
  const _STATE_DB = 'kaillera-state-cache';
  const _STATE_STORE = 'states';

  const _openStateDB = () =>
    new Promise((resolve) => {
      if (typeof indexedDB === 'undefined') return resolve(null);
      const req = indexedDB.open(_STATE_DB, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(_STATE_STORE);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    });

  const _getStateFromIDB = async (romHash) => {
    const db = await _openStateDB();
    if (!db) return null;
    return new Promise((resolve) => {
      const tx = db.transaction(_STATE_STORE, 'readonly');
      const req = tx.objectStore(_STATE_STORE).get(romHash);
      req.onsuccess = () => resolve(req.result ?? null);
      req.onerror = () => resolve(null);
    });
  };

  const _putStateToIDB = async (romHash, bytes) => {
    const db = await _openStateDB();
    if (!db) return;
    const tx = db.transaction(_STATE_STORE, 'readwrite');
    tx.objectStore(_STATE_STORE).put(bytes, romHash);
  };

  const waitForSmashTitleState = async (gm) => {
    if (!_isSmashRemix()) return;
    const mod = gm?.Module;
    if (!mod) return;

    if (_config?.skipSmashTitleWait === true) {
      mod.pauseMainLoop?.();
      const frame = mod._get_current_frame_count?.() ?? '?';
      _syncLog(`Smash Remix initial sync: title wait skipped by config at coreFrame=${frame}`);
      return;
    }

    if (_isSameRomEmulatorResume()) {
      mod.pauseMainLoop?.();
      const frame = mod._get_current_frame_count?.() ?? '?';
      _syncLog(`Smash Remix initial sync: same-ROM resume, capturing current state at coreFrame=${frame}`);
      return;
    }

    const start = performance.now();
    let titleFrame = -1;
    let fallbackFrame = -1;
    let fallbackElapsedAt = -1;
    let fallbackScene = 0;
    let lastConfirmPulseAt = -Infinity;
    let lastProgressLogAt = 0;
    setStatus('Waiting for title screen...');
    _syncLog('Smash Remix initial sync: waiting for title-screen state');

    try {
      mod.resumeMainLoop?.();
      while (performance.now() - start < INITIAL_SMASH_TITLE_TIMEOUT_MS) {
        _getRdramBase(mod);
        const scene = _readSceneCurr();
        const gameStatus = _readGameStatus();
        const frame = mod._get_current_frame_count?.() ?? 0;
        const elapsed = performance.now() - start;

        if (scene === 1) {
          if (titleFrame < 0) {
            titleFrame = frame;
            _syncLog(`Smash Remix initial sync: title reached at coreFrame=${frame}`);
          }
          if (frame - titleFrame >= INITIAL_SMASH_TITLE_SETTLE_FRAMES) {
            mod.pauseMainLoop?.();
            _syncLog(
              `Smash Remix initial sync: capturing title state at coreFrame=${frame} ` +
                `(settled ${frame - titleFrame}f)`,
            );
            return;
          }
        } else {
          titleFrame = -1;
        }

        if (
          elapsed >= INITIAL_SMASH_CONFIRM_AFTER_MS &&
          INITIAL_SMASH_CONFIRM_SCENES.has(scene) &&
          elapsed - lastConfirmPulseAt >= INITIAL_SMASH_CONFIRM_INTERVAL_MS
        ) {
          lastConfirmPulseAt = elapsed;
          try {
            KNShared.applyInputToWasm(0, INITIAL_SMASH_CONFIRM_INPUT);
            _syncLog(`Smash Remix initial sync: confirm pulse scene=${scene} coreFrame=${frame}`);
            await new Promise((resolve) => setTimeout(resolve, INITIAL_SMASH_CONFIRM_HOLD_MS));
          } finally {
            KNShared.applyInputToWasm(0, KNShared.ZERO_INPUT);
          }
          continue;
        }

        const fallbackReady =
          elapsed >= INITIAL_SMASH_MENU_FALLBACK_MS &&
          INITIAL_SMASH_FALLBACK_SCENES.has(scene) &&
          gameStatus >= 0 &&
          gameStatus !== 1;
        if (fallbackReady) {
          if (fallbackElapsedAt < 0 || fallbackScene !== scene) {
            fallbackFrame = frame;
            fallbackElapsedAt = elapsed;
            fallbackScene = scene;
            _syncLog(
              `Smash Remix initial sync: fallback scene=${scene} gameStatus=${gameStatus} ` +
                `reached at coreFrame=${frame}`,
            );
          }
          const fallbackSettledMs = elapsed - fallbackElapsedAt;
          if (fallbackSettledMs >= INITIAL_SMASH_MENU_SETTLE_MS) {
            mod.pauseMainLoop?.();
            _syncLog(
              `Smash Remix initial sync: capturing fallback scene=${scene} ` +
                `gameStatus=${gameStatus} at coreFrame=${frame} ` +
                `(settled ${Math.round(fallbackSettledMs)}ms, ${frame - fallbackFrame}f)`,
            );
            return;
          }
        } else {
          fallbackFrame = -1;
          fallbackElapsedAt = -1;
          fallbackScene = 0;
        }

        if (elapsed - lastProgressLogAt >= 5000) {
          lastProgressLogAt = elapsed;
          _syncLog(
            `Smash Remix initial sync: still waiting ` +
              `scene=${scene} gameStatus=${gameStatus} coreFrame=${frame} elapsedMs=${Math.round(elapsed)}`,
          );
        }

        await new Promise((resolve) => setTimeout(resolve, 50));
      }

      _syncLog(`Smash Remix initial sync: title wait timed out, capturing current scene=${_readSceneCurr()}`);
    } finally {
      mod.pauseMainLoop?.();
    }
  };

  // A guest whose own cache (IndexedDB or the server) had the starting state
  // still waits for the host's save-state: the host sends one on every path,
  // and only it carries the host's save RAM, and the state the host itself
  // starts from (a live capture when the host had no cache). Past the deadline
  // the guest starts from its cached copy without the host's save RAM.
  const HOST_INITIAL_STATE_WAIT_MS = 10000;
  let _hostInitialStateWaitTimer = null;
  const _clearHostInitialStateWait = () => {
    if (_hostInitialStateWaitTimer) clearTimeout(_hostInitialStateWaitTimer);
    _hostInitialStateWaitTimer = null;
  };
  const _markInitialStateReady = () => {
    _clearHostInitialStateWait();
    _clearInputsForNewMatch('initial-state-ready');
    _recordStartCohortIfMissing('initial-state-ready');
    _phase = PHASE_LOCKSTEP_READY;
    if (_rttComplete) broadcastLockstepReady();
    checkAllLockstepReady();
  };
  const _cachedInitialStateReady = (source) => {
    if (_playerSlot === 0) {
      _markInitialStateReady();
      return;
    }
    _clearHostInitialStateWait();
    _syncLog(`${source} copy loaded; waiting up to ${HOST_INITIAL_STATE_WAIT_MS}ms for the host's state and save RAM`);
    const sid = _sessionId;
    _hostInitialStateWaitTimer = setTimeout(() => {
      _hostInitialStateWaitTimer = null;
      if (sid !== _sessionId || _phase >= PHASE_LOCKSTEP_READY) return;
      _syncLog(`HOST-STATE-WAIT-TIMEOUT: starting from the ${source} copy without the host's save RAM`);
      _markInitialStateReady();
    }, HOST_INITIAL_STATE_WAIT_MS);
  };

  const fetchCachedState = async (romHash) => {
    _syncLog(`checking for cached state: ${romHash.substring(0, 16)}...`);

    if (_isSmashRemix()) {
      _syncLog('Smash Remix: bypassing cached pre-title state; using host title-screen capture');
      if (_playerSlot === 0 && !_cacheAttempted) {
        _cacheAttempted = true;
        sendInitialState();
      }
      return;
    }

    // 1. Check local IndexedDB first — instant, no network
    try {
      const idbBytes = await _getStateFromIDB(romHash);
      // The host's save-state already arrived and was loaded: keep it.
      if (_playerSlot !== 0 && _phase >= PHASE_LOCKSTEP_READY) return;
      if (idbBytes && idbBytes.length > 1000) {
        _syncLog(`cached state loaded from IndexedDB (${idbBytes.length} bytes)`);
        _guestStateBytes = idbBytes instanceof Uint8Array ? idbBytes : new Uint8Array(idbBytes);
        _guestStateKind = 'savestate';
        _guestStateHiddenWords = null;
        _guestStateAudioFifo = null;
        _guestStateHle = null;
        _guestStateSaveRam = null;
        _guestStateCapturedLocally = false;

        if (_playerSlot === 0) {
          compressAndEncode(new Uint8Array(_guestStateBytes))
            .then(async (encoded) => {
              const saveRam = await _encodeSaveRam(window.EJS_emulator?.gameManager?.Module);
              _syncLog(
                `sending cached state to guests via Socket.IO (${Math.round(encoded.compressedSize / 1024)}KB gzip)`,
              );
              _emitSaveStateToPlayers({
                type: 'save-state',
                frame: 0,
                stateFormat: 'savestate',
                sourceRuntimeFamily: _getRuntimeFamily(),
                data: encoded.data,
                saveRam,
              });
            })
            .catch((e) => _syncLog(`cached state relay failed: ${e.message || e}`));
        }

        _cachedInitialStateReady('IndexedDB');
        return;
      }
    } catch (e) {
      _syncLog(`IndexedDB state cache check failed: ${e.message || e}`);
    }

    // 2. Local IDB miss — use live capture / host relay (no cross-room server cache).
    _syncLog('no local cached state — using live capture');
    if (_playerSlot === 0 && !_cacheAttempted) {
      _cacheAttempted = true;
      sendInitialState();
    }
    // Guests: wait for save state via handleSaveStateMsg
  };

  async function sendInitialState() {
    if (typeof _config !== 'undefined' && _config?.resumeFromMatchId) return _sendMatchSave();
    const gm = window.EJS_emulator?.gameManager;
    if (!gm) return;
    const publication = typeof _recovery === 'undefined' ? undefined : _recovery.publication;
    const releaseBootRead = publication?.enterBootRead();
    if (publication && !releaseBootRead) return;
    try {
      await waitForSmashTitleState(gm);
      // A stale pre-match task must not read live running-match state.
      if (typeof _recovery !== 'undefined' && _recovery.publication?.holding()) return;
      const captured = _captureInitialStateBytes(gm);
      const bytes = captured.bytes;
      // Copy before compressAndEncode — worker transfer detaches the buffer
      const cacheBytes = new Uint8Array(bytes);
      const encoded = await compressAndEncode(bytes);
      const saveRam = await _encodeSaveRam(gm.Module);
      if (typeof _recovery !== 'undefined' && _recovery.publication?.holding()) return;
      _syncLog(
        `sending initial state via Socket.IO (${captured.kind}, ${Math.round(encoded.rawSize / 1024)}KB raw -> ${Math.round(encoded.compressedSize / 1024)}KB gzip` +
          `${saveRam ? `, save RAM ${Math.round(saveRam.length / 1024)}KB` : ', no save RAM'})`,
      );

      // Send via Socket.IO -- save state is ~1.5MB which crashes WebRTC
      // data channels (SCTP limit with maxRetransmits).
      _emitSaveStateToPlayers({
        type: 'save-state',
        frame: 0,
        stateFormat: captured.kind,
        sourceRuntimeFamily: _getRuntimeFamily(),
        hiddenWords: captured.hiddenWords,
        audioFifo: captured.audioFifo,
        ..._resyncExtrasFields({ hle: captured.hle }),
        data: encoded.data,
        saveRam,
      });

      // Use local state immediately so the host isn't blocked by the
      // cache round-trip. The blocking await fetch(POST 16MB) was causing
      // the host to stall for 10-30s while the guest started normally.
      _guestStateBytes = cacheBytes;
      _guestStateKind = captured.kind;
      _guestStateHiddenWords = captured.hiddenWords;
      _guestStateAudioFifo = captured.audioFifo;
      _guestStateHle = captured.hle ?? null;
      _guestStateCapturedLocally = captured.kind === 'kn-sync';
      _clearInputsForNewMatch('host-capture-ready');
      _recordStartCohortIfMissing('host-capture-ready');
      _phase = PHASE_LOCKSTEP_READY;
      if (_rttComplete) {
        broadcastLockstepReady();
      }
      checkAllLockstepReady();

      // Background: cache locally in IndexedDB for future games (fire-and-forget)
      const romHash = _config?.romHash;
      if (romHash && !_isSmashRemix()) {
        _putStateToIDB(romHash, new Uint8Array(cacheBytes)).catch(() => {});
      }
    } catch (err) {
      if (err?.name === 'AbortError') return;
      _syncLog(`failed to send initial state: ${err}`);
      if (_playerSlot === 0) _retryHostState();
    } finally {
      releaseBootRead?.();
    }
  }

  // The host's own starting state failed (its capture threw): no player has
  // a state from it yet, so it captures again HOST_STATE_RETRY_MS later, at
  // most HOST_STATE_ATTEMPTS in all, and then says it cannot start. With one
  // sync per start nothing else would try again, and nobody is behind a host
  // that is not ready itself: it sat at "Syncing..." for ever (I1). A state
  // the host has but cannot get to its players (the relay stalls) is the load
  // deadline's: it leaves them out, the host runs alone, and they join late.
  const HOST_STATE_ATTEMPTS = 3;
  const HOST_STATE_RETRY_MS = 2000;
  let _hostStateFailures = 0;
  let _hostStateRetry = null;
  const _endHostStateRetry = () => {
    _hostStateRetry?.cancel();
    _hostStateRetry = null;
    _hostStateFailures = 0;
  };
  const _retryHostState = () => {
    if (_phase !== PHASE_SYNCING || _isSpectator) return;
    _hostStateFailures++;
    if (_hostStateFailures >= HOST_STATE_ATTEMPTS) {
      _syncLog(`SYNC-HOST-STATE-FAILED after ${_hostStateFailures} attempts`);
      setStatus('Could not prepare the starting state — reload to try again');
      KNEvent('stall', 'The host could not prepare the starting state', { attempts: _hostStateFailures });
      return;
    }
    _syncLog(`SYNC-HOST-STATE-RETRY ${_hostStateFailures + 1}/${HOST_STATE_ATTEMPTS} in ${HOST_STATE_RETRY_MS}ms`);
    _hostStateRetry?.cancel();
    const wait = window.KNCore.startGroup.startDeadline({
      deadlineMs: HOST_STATE_RETRY_MS,
      onDeadline: () => {
        if (_hostStateRetry !== wait) return;
        _hostStateRetry = null;
        if (_phase === PHASE_SYNCING) sendInitialState();
      },
    });
    _hostStateRetry = wait;
  };

  const handleSaveStateMsg = async (msg) => {
    if (_isSpectator) return;
    if (typeof _config !== 'undefined' && _config?.resumeFromMatchId) {
      if (_playerSlot !== 0 && _phase < PHASE_LOCKSTEP_READY && msg.stateFormat === 'match-return')
        await _receiveMatchSave(msg);
      return;
    }
    if (msg.stateFormat === 'match-return') return;
    // Already loaded: a cached copy that stopped waiting for this message.
    if (_phase >= PHASE_LOCKSTEP_READY) return;
    _syncLog('received initial state');
    setStatus('Loading initial state...');

    try {
      const bytes = await decodeAndDecompress(msg.data);
      const saveRam = await _decodeSaveRam(msg);
      if (_phase >= PHASE_LOCKSTEP_READY) return; // HOST-STATE-WAIT-TIMEOUT fired meanwhile
      _guestStateBytes = bytes;
      _guestStateKind = msg.stateFormat === 'kn-sync' ? 'kn-sync' : 'savestate';
      _guestStateHiddenWords = Array.isArray(msg.hiddenWords) ? msg.hiddenWords.map((w) => w >>> 0) : null;
      _guestStateAudioFifo = Array.isArray(msg.audioFifo) ? msg.audioFifo.map((w) => w >>> 0) : null;
      _guestStateHle = _guestStateKind === 'kn-sync' ? _resyncExtrasFromFields(msg).hle : null;
      _guestStateSaveRam = saveRam;
      _guestStateCapturedLocally = false;
      _syncLog(
        `initial state decompressed (${_guestStateKind}, ${bytes.length} bytes, ` +
          `save RAM ${_guestStateSaveRam ? `${_guestStateSaveRam.length} bytes` : 'none'})`,
      );

      // Cache locally for next time
      const romHash = _config?.romHash;
      if (romHash && !_isSmashRemix()) _putStateToIDB(romHash, new Uint8Array(bytes)).catch(() => {});

      _markInitialStateReady();
    } catch (err) {
      _syncLog(`failed to decompress initial state: ${err}`);
    }
  };

  // -- Late join -------------------------------------------------------------

  // Host: the slots its next roster lists (itself, every peer not held as a
  // late joiner and not leaving), in order.
  const _hostRosterSlots = () => {
    const slotSet = new Set([_playerSlot]);
    for (const [sid, p] of Object.entries(_peers)) {
      if (_isPeerPendingLateJoin(sid, p)) continue;
      if (p.slot !== null && p.slot !== undefined && !p._intentionalLeave) {
        slotSet.add(p.slot);
      }
    }
    return [...slotSet].sort((a, b) => a - b);
  };

  const _broadcastRoster = () => {
    if (_playerSlot !== 0) return;
    const slots = _hostRosterSlots();
    const slotSet = new Set(slots);
    // The host's frame, or the last roster's when a replay has the host below
    // it: a guest drops a roster older than the last one it filed.
    const rosterFrame = Math.max(_frameNum, _lastBroadcastRosterFrame);
    _lastBroadcastRosterFrame = rosterFrame;
    _recordHostInputRoster(rosterFrame, slots);
    // The match stays scheduled only while every player page in it can.
    const maskScheduled = window.KNCore.controllerMask.matchScheduled(
      _maskMatchScheduled && _maskSchedule.active(),
      slots.filter((slot) => slot !== _playerSlot).map(_maskSlotCapable),
    );
    if (!maskScheduled) _fallBackToImmediateMasks(`roster f=${rosterFrame} has a page that cannot schedule`);
    for (const slot of slots) {
      if (slot !== _playerSlot && !_activeRoster?.has(slot) && _admissionInputFloor(slot) > 0) {
        _awaitFirstInputAfterReset[slot] = true;
      }
    }
    // The players this roster removes: on the scheduled rule each one's
    // input is cut at this roster frame, the host's inputs below it sent
    // just before the roster (`roster-cut:`); on the immediate rule its slot
    // is emptied now, as before the rule.
    const cuts = [];
    const rbModCut = window.EJS_emulator?.gameManager?.Module;
    for (const slot of _activeRoster ?? []) {
      if (slot === _playerSlot || slotSet.has(slot) || !_isValidPlayerSlot(slot) || !_useCRollback) continue;
      if (_cutGoverns(slot) || !rbModCut?._kn_feed_input) continue;
      if (maskScheduled) {
        const cut = _hostRosterCut(rbModCut, slot, rosterFrame);
        _cutRemovedInput(rbModCut, slot, cut, 'broadcast-roster');
        cuts.push(window.KNCore.removedInput.encodeRosterCut(cut));
      }
    }
    // A slot kept for a cut this roster did not make (the immediate rule, or
    // a slot the roster still lists) is emptied, as before the rule.
    for (const slot of _coreSlotsKeptForCut) {
      if (!_cutGoverns(slot) && rbModCut?._kn_rollback_slot_reset) {
        rbModCut._kn_rollback_slot_reset(slot);
        _corePhantomHistory.delete(slot);
      }
    }
    _coreSlotsKeptForCut.clear();
    _lastRosterCuts = cuts;
    _activeRoster = slotSet;
    _fileRosterControllerMask(rosterFrame, slots, 'broadcast-roster');
    // Always 4 — see roster DC handler comment for rationale.
    rb_numPlayers = 4;
    const rbMod = window.EJS_emulator?.gameManager?.Module;
    if (_useCRollback && rbMod?._kn_set_num_players) {
      rbMod._kn_set_num_players(rb_numPlayers);
      _syncLog(`C-ROLLBACK num_players updated to ${rb_numPlayers}`);
    }
    const msg = `roster:${rosterFrame}:${slots.join(',')}`;
    _syncLog(
      `ROSTER broadcast: frame=${rosterFrame} slots=[${slots.join(',')}] mask=${maskScheduled ? 'scheduled' : 'immediate'}`,
    );
    for (const [sid, p] of Object.entries(_peers)) {
      if (_isPeerPendingLateJoin(sid, p)) continue;
      if (p.dc?.readyState === 'open') {
        try {
          if (maskScheduled) {
            for (const cut of cuts) p.dc.send(cut);
            p.dc.send(`roster-mask:${rosterFrame}`);
          }
          p.dc.send(msg);
        } catch (_) {}
      }
    }
  };

  // The host offers the bridge on every ROM, on Smash Remix when the match
  // is on the scheduled rule (KNCore.lateJoinInput.bridgeOffered): a Remix
  // match on the immediate rule keeps the old bootstrap, whose placeholders
  // the bridge's wait would refuse. A joiner takes a bridge whenever one comes.
  const _snapshotLateJoinBridgeSources = (joiningSid) => {
    const ownSid = socket?.id; // The targeted signaling wrapper only forwards emits.
    if (!_useCRollback || !_activeRoster || !ownSid) return null;
    if (!window.KNCore.lateJoinInput.bridgeOffered(_isSmashRemix(), _maskSchedule.active())) return null;
    const own = { slot: _playerSlot, sid: ownSid, peer: null, history: _localInputs };
    const originals = [own];
    for (const [sid, peer] of Object.entries(_peers)) {
      const { slot } = peer;
      if (
        sid === joiningSid ||
        peer.synthetic ||
        peer._intentionalLeave ||
        !_isValidPlayerSlot(slot) ||
        !_activeRoster.has(slot) ||
        _isPeerPendingLateJoin(sid, peer)
      )
        continue;
      originals.push({ slot, sid, peer, gen: _syncQueueGen[sid] || 0, history: _remoteInputs[slot] });
    }
    return originals;
  };

  const _readLateJoinBridge = (frame, delay, sources) =>
    window.KNCore.collectLateJoinInputBridge(
      frame,
      delay,
      sources.map(({ slot, sid, peer, gen, history }) => {
        const sameSource = peer
          ? _peers[sid] === peer &&
            (_syncQueueGen[sid] || 0) === gen &&
            _activeRoster?.has(slot) &&
            _remoteInputs[slot] === history
          : socket?.id === sid && _localInputs === history;
        // Keep the original ownership manifest even if a source reset during
        // compression. Its old samples are unusable, not proof of absence.
        return {
          slot,
          sid,
          confirmed: (f) => (sameSource && history?.[f] !== KNShared.ZERO_INPUT ? history?.[f] : undefined),
        };
      }),
    );

  const _restoreLateJoinInputBridge = (msg, peersAtArrival) => {
    const sources = window.KNCore.decodeLateJoinInputBridge(msg.inputBridge, msg.frame, DELAY_FRAMES, _playerSlot);
    let restored = 0;
    for (const { slot, sid, frames } of sources) {
      const saved = peersAtArrival.get(sid);
      if (
        !saved ||
        _peers[sid] !== saved.peer ||
        (_syncQueueGen[sid] || 0) !== saved.gen ||
        saved.peer.slot !== slot ||
        saved.peer.synthetic
      )
        continue;
      const history = (_remoteInputs[slot] ??= {});
      for (const [f, buttons, lx, ly, cx, cy] of frames) {
        if (history[f] !== undefined && history[f] !== KNShared.ZERO_INPUT) continue;
        history[f] = { buttons, lx, ly, cx, cy };
        _consumeLateJoinSeededInput(slot, f);
        restored++;
      }
    }
    if (restored) _syncLog(`late-join input bridge: restored ${restored} confirmed inputs at f=${msg.frame}`);
  };

  // The snapshot is from H, before the engine uses input H-delay. The
  // bridge can contain all, some, or none of the real input still to apply.
  // Keep Ready and local sends independent; only this guest's native step
  // waits, and ordinary resends supply a specific gap behind a later packet.
  let _lateJoinOriginalWait = null;
  // Separate provenance, not a change to the startup kind (which also
  // controls the menu barrier). This guest loaded the *running* host; only
  // the directly validated original-input handoff can retire the generic
  // JIT startup correction, never a missing bridge or a separate resync.
  /** @type {{epoch: number, ownSid: string, mod: object, sources: Array<{slot: number, sid: string, peer: object, gen: number}>, progress: import('../src/late-join-input-bridge.ts').LateJoinBootProgress} | null} */
  let _lateJoinBootContinuation = null;
  const _currentLateJoinBootContinuation = (mod) => {
    const c = _lateJoinBootContinuation;
    if (!c) return null;
    if (
      c.epoch !== _syncQueueEpoch ||
      c.ownSid !== socket?.id ||
      c.mod !== mod ||
      !_useCRollback ||
      _isSmashRemix() ||
      _lateJoinLostHost ||
      _activeRoster?.size !== c.sources.length + 1 ||
      !_activeRoster.has(_playerSlot) ||
      c.sources.some(
        ({ slot, sid, peer, gen }) =>
          !_activeRoster.has(slot) || _peers[sid] !== peer || peer.slot !== slot || (_syncQueueGen[sid] || 0) !== gen,
      )
    ) {
      _lateJoinBootContinuation = null;
      return null;
    }
    return c;
  };
  const _takeLateJoinBootContinuation = (mod) => {
    const proven = _currentLateJoinBootContinuation(mod)?.progress === 'validated';
    _lateJoinBootContinuation = null;
    return proven;
  };
  const _beginLateJoinOriginalWait = (msg, mod, bridgePeers) => {
    _lateJoinBootContinuation = null;
    if (!mod?._kn_pre_tick || !Object.hasOwn(msg, 'inputBridge')) return null;
    const sources = window.KNCore.decodeLateJoinInputBridge(msg.inputBridge, msg.frame, DELAY_FRAMES, _playerSlot);
    const slots = new Map(sources.map(({ slot, sid }) => [slot, sid]));
    if (!slots.has(0)) slots.clear(); // malformed new handoff; no ownership to infer
    _lateJoinOriginalWait = {
      from: Math.max(0, msg.frame - DELAY_FRAMES),
      through: msg.frame + DELAY_FRAMES + KN_MAX_VISIBLE_ROLLBACK_DEPTH,
      deadline: performance.now() + LATE_JOIN_TIMEOUT_MS,
      slots,
      failed: false,
    };
    const sid = socket?.id;
    // With only one original, this is the 2P path. Preserve its existing
    // behavior. Capture the identities from arrival, not a later reconnect.
    if (msg.frame > 0 && slots.size >= 2 && sid && bridgePeers && !window._knBootSyncDone) {
      const originals = [...slots].map(([slot, sourceSid]) => ({
        slot,
        sid: sourceSid,
        ...bridgePeers.get(sourceSid),
      }));
      if (originals.every(({ slot, peer }) => peer?.slot === slot && !peer.synthetic)) {
        _lateJoinBootContinuation = {
          epoch: _syncQueueEpoch,
          ownSid: sid,
          mod,
          sources: originals,
          progress: { next: _lateJoinOriginalWait.from, through: _lateJoinOriginalWait.through },
        };
      }
    }
    return slots;
  };

  const _waitForLateJoinOriginalInput = () => {
    const wait = _lateJoinOriginalWait;
    if (!wait) return false;
    const apply = _frameNum - DELAY_FRAMES;
    const boot = _lateJoinBootContinuation;
    const noteBootProgress = () => {
      const current = _currentLateJoinBootContinuation(window.EJS_emulator?.gameManager?.Module);
      if (!current) return;
      const progress = window.KNCore.lateJoinBootProgress(current.progress, apply);
      if (progress === null) _lateJoinBootContinuation = null;
      else current.progress = progress;
    };
    if (apply > wait.through && wait.slots.size) {
      // The native cursor must also have traversed the interval. Do not
      // validate a jump caused by a resync or a non-native fallback.
      if (!wait.failed && boot?.mod._kn_get_frame?.() === _frameNum) noteBootProgress();
      else _lateJoinBootContinuation = null;
      _lateJoinOriginalWait = null;
      return false;
    }
    if (wait.failed) return true;
    if (wait.slots.size) {
      if (apply < wait.from) return false;
      let missing = false;
      for (const [slot, sid] of wait.slots) {
        const inactive = _lateJoinInputWindows.get(slot);
        if (inactive && apply >= inactive.absentSince && (inactive.first === null || apply < inactive.first)) {
          // Proven inactive frames are safe to skip for play, but not proof
          // of an uninterrupted handoff from the original active cohort.
          _lateJoinBootContinuation = null;
          continue;
        }
        const peer = _peers[sid];
        const input = _remoteInputs[slot]?.[apply];
        if (peer?.slot === slot && input !== undefined && input !== KNShared.ZERO_INPUT) continue;
        missing = true;
        if (peer?.slot === slot) _askForMissingInputs(peer, apply, apply);
      }
      if (!missing) {
        if (_lateJoinBootContinuation) noteBootProgress();
        return false;
      }
      if (performance.now() < wait.deadline) return true;
    }
    // Do not release a missing input at the deadline or auto-rejoin in a
    // loop. Established players already got Ready; the guest can reload.
    wait.failed = true;
    _lateJoinBootContinuation = null;
    _syncLog(`LATE-JOIN-INPUT-FAILED frame=${_frameNum} apply=${apply} sources=${wait.slots.size}`);
    const message = 'Could not sync the other players’ inputs. Reload to rejoin the match.';
    setStatus(message);
    const onFailure = _config?.onLateJoinInputFailed;
    queueMicrotask(() => {
      if (_lateJoinOriginalWait !== wait) return;
      if (onFailure) onFailure(message);
      else stop();
    });
    return true;
  };

  const _finishLateJoinOriginalWaitAtSync = (frame) => {
    _lateJoinBootContinuation = null; // a separate native state is not continuation of the first handoff
    // A validated, aligned native state settles input IDs strictly before
    // frame - delay; later IDs cannot be skipped even after a successful load.
    if (_lateJoinOriginalWait && frame - DELAY_FRAMES > _lateJoinOriginalWait.through) _lateJoinOriginalWait = null;
  };

  // The first player into a match the host ran alone at a delay of 0: at the
  // frame of the state it sends (H), the host arms its C engine again with
  // the delay this join negotiates, and the joiner arms with it from the
  // state (specs/engine_start.qnt, REARM_AT_JOIN). Alone, the host made no
  // rollback and runs no replay, and the joiner's slot was inactive, so
  // nothing reaches back before H (noRollbackBeforeTheRearm). The host made
  // no input for H..H+delay-1 (at 0 each input applied at the frame it was
  // made): they are neutral here, and the bridge gives the joiner the same.
  const _rearmForFirstPlayer = (remoteSid, frame) => {
    const mod = window.EJS_emulator?.gameManager?.Module;
    const others = _activeRoster ? [..._activeRoster].filter((slot) => slot !== _playerSlot) : [];
    const replayDepth = mod?._kn_get_replay_depth?.() ?? 0;
    if (others.length || replayDepth > 0 || !window._rbDoInit) {
      _syncLog(`DELAY-AT-JOIN skipped f=${frame}: others=[${others.join(',')}] replayDepth=${replayDepth}`);
      return;
    }
    const peer = _peers[remoteSid];
    const samples = peer?.rttSamples?.length ? peer.rttSamples : peer?._rttSamples;
    const own = window.getFixedDelayPreference?.() ?? _delayFromRttSamples(samples, _delayIsLockstep()) ?? 0;
    const offered = _lateJoinOfferedDelay.get(remoteSid) || 0;
    const delay = window.KNCore.delayAtJoin(DELAY_FRAMES, own, offered, clampRollbackDelay(DEFAULT_DELAY_FRAMES));
    if (delay === DELAY_FRAMES) return;
    for (let f = frame; f < frame + delay; f++) _localInputs[f] = { ...KNShared.ZERO_INPUT };
    const prev = DELAY_FRAMES;
    _noteDelayChange(prev);
    DELAY_FRAMES = delay;
    window._rbDoInit(delay, frame, 'first player joined');
    window.showEffectiveDelay?.(delay, delay);
    _syncLog(
      `DELAY-AT-JOIN ${prev} -> ${delay} f=${frame} joiner=${remoteSid} own=${own} offered=${offered} ` +
        `samples=${samples?.length ?? 0} — armed again for the first player`,
    );
  };

  async function sendLateJoinState(remoteSid) {
    // Look up slot from _peers first, fall back to _knownPlayers.
    // The peer's WebRTC connection may have failed/disconnected (removed
    // from _peers by handlePeerDisconnect), but the player is still in the
    // Socket.IO room and can receive the state via Socket.IO relay.
    let peerSlot = _peers[remoteSid]?.slot;
    if (peerSlot === null || peerSlot === undefined) {
      peerSlot = _knownPlayers[remoteSid]?.slot;
    }
    if (peerSlot === null || peerSlot === undefined) {
      _syncLog(
        `sendLateJoinState: no slot for ${remoteSid}, peers=[${Object.keys(_peers).join(',')}] known=[${Object.keys(_knownPlayers).join(',')}]`,
      );
      return;
    }
    if (typeof _recovery !== 'undefined' && _recovery.publication?.holding())
      return _deferMatchCapture('late:' + peerSlot, remoteSid, () => sendLateJoinState(remoteSid));
    _markPendingLateJoinPeer(remoteSid, peerSlot, 'state transfer');
    // Keep the drop marker through capture/compression: failed serves must
    // never let mesh healing activate a guest that has not loaded state.
    // A repeated request for a joiner already being served (its state was
    // lost, or is still being compressed) is the same serve: it keeps the
    // deadline of the first, or each repeat would push the pause back.
    const servedAs = _lateJoinServing.get(remoteSid);
    const serveId = servedAs ?? ++_lateJoinServeSeq;

    if (_hostReconnectBlocksNativeCapture()) return;
    const reconnectFence = _hostReconnectFenceVersion;
    const gm = window.EJS_emulator?.gameManager;
    if (!gm) {
      _syncLog(`sendLateJoinState: gameManager not ready`);
      _clearPendingLateJoinPeer(remoteSid, peerSlot, 'state transfer unavailable');
      return;
    }

    const serveEpoch = _syncQueueEpoch;
    const serveGen = _syncQueueGen[remoteSid] || 0;
    const servePeer = _peers[remoteSid] || null;
    const ownsServe = () =>
      _lateJoinServing.get(remoteSid) === serveId &&
      reconnectFence === _hostReconnectFenceVersion &&
      serveEpoch === _syncQueueEpoch &&
      serveGen === (_syncQueueGen[remoteSid] || 0) &&
      (!servePeer || servePeer === _peers[remoteSid]);

    try {
      // Pause lockstep FIRST — freeze all players before capturing state
      // so no frames advance during the async compression below. Without
      // this, the tick loop can run N frames between getState() and the
      // moment we read _frameNum, causing the late joiner to load state
      // from frame X but think they're at frame X+N (cursor desync).
      if (servedAs === undefined || _lateJoinPausedAt === null) _lateJoinPausedAt = performance.now();
      _syncLog(`pausing for late-join at frame ${_frameNum}`);
      // I1 (MF5): the pause has a wall-clock deadline from the moment it
      // begins, not from when the state has been compressed: a worker that
      // never answers would otherwise leave the host paused. If the joiner's
      // "ready" does not come (its DC died mid-transfer, its worker hung),
      // resume and hard-disconnect it so it retries from a clean slate.
      // The timer acts only on its own serve: by the time it fires this
      // joiner may be playing and the pause may be for someone else.
      _lateJoinServing.set(remoteSid, serveId);
      const armTimer = servedAs === undefined;
      const onServeDeadline = () => {
        if (_lateJoinServing.get(remoteSid) !== serveId) return;
        _lateJoinServing.delete(remoteSid);
        _lateJoinStateSent.delete(remoteSid);
        _pendingLateJoinReadySids.delete(remoteSid);
        const elapsed = _lateJoinPausedAt === null ? 0 : Math.round(performance.now() - _lateJoinPausedAt);
        _syncLog(
          `LATE-JOIN-TIMEOUT elapsed=${elapsed}ms joiner=${remoteSid} — ` +
            `resuming without joiner, hard-disconnecting so they can retry`,
        );
        // Force the joiner out so it retries fresh. If the peer object is
        // already gone, only the pending mark is left to clear.
        if (_peers[remoteSid]) {
          hardDisconnectPeer(remoteSid);
        } else {
          _clearPendingLateJoinPeer(remoteSid, peerSlot, 'late-join timeout');
        }
        _endLateJoinPauseIfNoneServed(`timeout for ${remoteSid}`);
      };
      if (armTimer) setTimeout(onServeDeadline, LATE_JOIN_TIMEOUT_MS);
      for (const [sid, p] of Object.entries(_peers)) {
        // The pause is for existing players while the host captures a stable
        // state. The joiner is not part of the running timeline yet; pausing
        // it can leave its freshly-loaded loop held by admission.
        if (sid === remoteSid) continue;
        if (p.dc?.readyState === 'open') {
          try {
            p.dc.send('late-join-pause');
          } catch (_) {}
        }
      }

      // Capture state + frame number + RNG atomically while paused
      const capturedFrame = _frameNum;
      if (DELAY_FRAMES === 0 && _useCRollback) {
        try {
          _rearmForFirstPlayer(remoteSid, capturedFrame);
        } catch (e) {
          _handleCoreFatal('rollback-init', e);
          return;
        }
      }
      const bridgeSources = _useCRollback ? _snapshotLateJoinBridgeSources(remoteSid) : null;
      const raw = gm.getState();
      const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);

      // Read game-specific RNG/settings values from RDRAM (while paused)
      let hiddenWords = null;
      let audioFifo = null;
      const hMod = gm.Module;
      hiddenWords = _captureHiddenStateWords(hMod);
      audioFifo = _captureAudioFifoState(hMod);
      const saveRamBytes = _captureSaveRam(hMod);

      // Async compression is safe now — tick loop is frozen
      _lateJoinStateSent.delete(remoteSid);
      const encoded = await compressAndEncode(bytes);
      const saveRam = saveRamBytes ? (await compressAndEncode(saveRamBytes)).data : null;
      // The serve was ended while the state was being compressed (its timer
      // fired, the joiner left, the match stopped): nothing to send.
      if (!ownsServe()) {
        _syncLog(`late-join state for ${remoteSid} not sent: the serve ended while compressing`);
        return;
      }

      _syncLog(
        `sending late-join state to ${remoteSid} (${Math.round(encoded.rawSize / 1024)}KB raw -> ${Math.round(encoded.compressedSize / 1024)}KB gzip) frame: ${capturedFrame}`,
      );

      const message = {
        type: 'late-join-state',
        targetSid: remoteSid,
        frame: capturedFrame,
        data: encoded.data,
        effectiveDelay: DELAY_FRAMES,
        // This page runs every frame on the C engine, at a delay of 0 too.
        // A host from before that ran a delay of 0 on the old JS path.
        cEngine: _useCRollback,
        rbTransport: _rbTransport,
        saveRam,
        hiddenWords,
        audioFifo,
        // The controller masks from the state's frame on: the joiner runs
        // them as every other page does.
        controllerMasks: _maskSchedule.active() ? _maskSchedule.wireFrom(capturedFrame) : null,
      };
      // Original peers can advance briefly before receiving the pause.
      // Their real input may arrive while compression runs; pair it
      // only with the same roster/connection generation captured above.
      if (bridgeSources) message.inputBridge = _readLateJoinBridge(capturedFrame, DELAY_FRAMES, bridgeSources);
      _signalSocket.emit('data-message', message);
      _lateJoinStateSent.set(remoteSid, { serveId, epoch: serveEpoch, gen: serveGen, peer: servePeer });
    } catch (err) {
      if (!ownsServe()) return;
      _syncLog(`failed to send late-join state: ${err}`);
      _clearPendingLateJoinPeer(remoteSid, peerSlot, 'state transfer failed');
      _lateJoinServing.delete(remoteSid);
      _endLateJoinPauseIfNoneServed(`state transfer to ${remoteSid} failed`);
    }
  }

  // Joiner: a full resync from the host after a late join during which the
  // channel to the host was lost. Asked once the state is loaded and the
  // channel is open; until then the marker waits for the channel's open. The
  // marker is cleared only when a state is applied (applySyncState). Each
  // request has the resync request's own deadline (I1), which calls this
  // again; after LATE_JOIN_LOST_HOST_MAX_ASKS unanswered asks it gives up.
  const _resyncAfterLostHost = (source) => {
    // The step is lateJoinLostHostStep (web/src/resync-request.ts, proved).
    const hostDc = Object.values(_peers).find((p) => p.slot === 0)?.dc;
    const step = window.KNCore.resyncRequest.lateJoinLostHostStep(
      _lateJoinLostHost,
      _playerSlot === 0,
      _phase === PHASE_RUNNING,
      hostDc?.readyState === 'open',
      _resyncRequestInFlight,
      _lateJoinLostHostAsks,
      LATE_JOIN_LOST_HOST_MAX_ASKS,
    );
    if (step === 'idle') return;
    if (step === 'waitForChannel') {
      _syncLog(`late-join resync after a lost host channel waits for it to open (${source})`);
      return;
    }
    // A request already out: its answer, applied, clears the marker; its
    // deadline brings this back if none comes.
    if (step === 'inFlight') {
      _syncLog(`late-join resync after a lost host channel: a resync is already on its way (${source})`);
      return;
    }
    if (step === 'giveUp') {
      _lateJoinLostHost = false;
      _lateJoinLostHostAsks = 0;
      // Its asks marked a "now" resync owed: this give-up ends that too.
      _owedResync = false;
      _owedResyncAsksAgain = 0;
      _syncLog(
        `LATE-JOIN-LOST-HOST-GIVEUP f=${_frameNum} (${source}): ${LATE_JOIN_LOST_HOST_MAX_ASKS} resync requests went unanswered`,
      );
      KNEvent('late-join-lost-host-giveup', 'No resync from the host after a late join', {
        asks: LATE_JOIN_LOST_HOST_MAX_ASKS,
      });
      return;
    }
    _lateJoinLostHostAsks++;
    _setLastSyncState(null, 'late-join-lost-host');
    _clearSyncTarget();
    const requestId = _beginResyncRequest();
    try {
      _sendResyncRequest(hostDc, requestId, 'sync-request-full');
      _syncLog(
        `LATE-JOIN-LOST-HOST-RESYNC f=${_frameNum} ask=${_lateJoinLostHostAsks}/${LATE_JOIN_LOST_HOST_MAX_ASKS} ` +
          `(${source}): sent sync-request-full to the host`,
      );
    } catch (e) {
      _syncLog(`late-join resync request failed: ${e}`);
      _resyncRequestInFlight = false;
      // Bounded by the count above.
      _resyncAfterLostHost(`${source}, send failed`);
    }
  };

  const handleLateJoinState = async (msg) => {
    if (msg.targetSid && !_isOwnSid(msg.targetSid)) return;
    if (_isSpectator) return;
    if (_phase === PHASE_RUNNING) return; // already running, ignore duplicate
    // Reject duplicate state packets while a load is in-flight: the body
    // awaits decompress + multiple HEAPU8 writes, and a concurrent second
    // pass would race those writes and corrupt joiner memory.
    if (_isApplyingLateJoinState) {
      _syncLog('ignoring duplicate late-join state — already applying');
      return;
    }
    _isApplyingLateJoinState = true;
    const session = _sessionId;
    const phase = _phase;
    const bridgeEpoch = _syncQueueEpoch;
    // The host sent a bridge only where its rule offers one (bridgeOffered).
    const bridgePeers = Array.isArray(msg.inputBridge)
      ? new Map(Object.entries(_peers).map(([sid, peer]) => [sid, { peer, gen: _syncQueueGen[sid] || 0 }]))
      : null;

    _syncLog(`received late-join state for frame ${msg.frame}`);
    _awaitingLateJoinState = false;
    _lateJoinWait?.stateArrived();
    // Ensure the loading overlay is up — the EJS canvas may already be
    // painting boot frames (N64 logo) and we don't want the joiner to see
    // them between now and the state restore that follows below.
    if (typeof window.knShowGameLoading === 'function') {
      try {
        window.knShowGameLoading();
      } catch (_) {}
    }
    setStatus('Loading late-join state...');

    try {
      // I1 (MF5): wrap the worker round-trip in a Promise.race with
      // LATE_JOIN_TIMEOUT_MS deadline. If the compression worker
      // hangs (stuck pthread, corrupted buffer, etc) we abort the
      // late-join and let the host's LATE-JOIN-TIMEOUT handler
      // hard-disconnect us for a fresh retry instead of freezing
      // indefinitely. See spec §MF5, audit §C5.
      let bytes;
      try {
        bytes = await Promise.race([
          decodeAndDecompress(msg.data),
          new Promise((_resolve, reject) =>
            setTimeout(() => reject(new Error('WORKER-STALL: late-join decompress')), LATE_JOIN_TIMEOUT_MS),
          ),
        ]);
      } catch (_workerErr) {
        _syncLog(`WORKER-STALL late-join decompress failed: ${_workerErr.message}`);
        return;
      }
      const gm = window.EJS_emulator?.gameManager;
      if (!gm) {
        _syncLog('gameManager not ready');
        return;
      }
      const stillJoining = () => session === _sessionId && phase === _phase && gm === window.EJS_emulator?.gameManager;
      if (!stillJoining()) return;

      if (msg.effectiveDelay !== undefined && msg.effectiveDelay !== null) {
        const parsedDelay = parseInt(msg.effectiveDelay, 10);
        const roomDelay = gm.Module?._kn_pre_tick && parsedDelay > 0 ? clampRollbackDelay(parsedDelay) : parsedDelay;
        DELAY_FRAMES = Number.isFinite(roomDelay) && roomDelay >= 0 ? roomDelay : DELAY_FRAMES;
        _syncLog(`late-join: using room delay ${DELAY_FRAMES}`);
      }

      // Write SAVE_RAM before enterManualMode so boot frame reads host's EEPROM
      const mod = gm.Module;
      const saveRam = await _decodeSaveRam(msg);
      if (!stillJoining()) return;
      _writeSaveRam(mod, saveRam, 'late-join-state');

      // Bounds-check the late-join blob before writing into WASM memory.
      // A malicious host could ship a truncated/oversized state that crashes
      // the load path or scribbles past expected limits. Reject anything
      // outside a sane range as malformed. With the 8MB Expansion Pak the
      // savestate is ~16MB (Smash Remix: 16400KB); an 8MB cap rejected every
      // Remix late join, so the joiner timed out and retried in a loop
      // (room 5AB4NK8U, 2026-09-27).
      const _LATE_JOIN_STATE_MIN = 1024; // 1KB — anything smaller can't be valid
      const _LATE_JOIN_STATE_MAX = 24 * 1024 * 1024;
      if (
        !(bytes instanceof Uint8Array) ||
        bytes.length < _LATE_JOIN_STATE_MIN ||
        bytes.length > _LATE_JOIN_STATE_MAX
      ) {
        _syncLog(
          `late-join state rejected: invalid blob size ${bytes?.length ?? 'n/a'} (expected ${_LATE_JOIN_STATE_MIN}..${_LATE_JOIN_STATE_MAX})`,
        );
        return;
      }
      if (mod?.knWaitForManualSchedulerIdle) {
        // A paused joiner can still have an Asyncify frame outstanding.
        enterManualMode();
        let wait;
        if (mod.knWaitForManualSchedulerIdle(() => wait.done())) {
          wait = window.KNCore.startGroup.startDeadline({
            deadlineMs: INITIAL_CORE_WAIT_MS,
            onDeadline: () => {
              if (stillJoining()) _syncLog('late-join state: previous emulator frame timed out');
            },
          });
          _syncLog('late-join state: waiting for the previous emulator frame');
          if ((await wait.outcome) !== 'done' || !stillJoining()) return;
          _syncLog('late-join state: previous emulator frame finished');
        }
      }

      // Load state synchronously if available, else async
      if (mod?._kn_load_state_immediate) {
        const statePtr = mod._malloc(bytes.length);
        if (!statePtr) {
          _syncLog(`late-join state rejected: _malloc(${bytes.length}) failed`);
          return;
        }
        try {
          mod.HEAPU8.set(bytes, statePtr);
          mod._kn_load_state_immediate(statePtr, bytes.length);
        } finally {
          mod._free(statePtr);
        }
      } else {
        gm.loadState(bytes);
        if (mod?._task_queue_check) mod._task_queue_check();
      }
      _restoreHiddenStateWords(
        mod,
        Array.isArray(msg.hiddenWords) ? msg.hiddenWords.map((w) => w >>> 0) : null,
        'late-join-state',
      );
      _restoreAudioFifoState(
        mod,
        Array.isArray(msg.audioFifo) ? msg.audioFifo.map((w) => w >>> 0) : null,
        'late-join-state',
      );

      // Re-apply cheats after state load — loadState can clear the cheat
      // table, losing cheats applied during boot. Only for vanilla SSB64.
      if (_config?.disableStandardCheats === true) {
        KNShared.clearCheats(false);
      } else if (!_isSmashRemix()) {
        KNShared.applyStandardCheats(KNShared.SSB64_ONLINE_CHEATS);
      }

      enterManualMode();

      // Write SAVE_RAM again after loadState (in case loadState overwrote it)
      if (_writeSaveRam(mod, saveRam, 'late-join-state')) {
        _syncLog(`late-join: host save RAM applied (${saveRam.length} bytes)`);
      }

      // Start at host's current frame (host is paused at msg.frame)
      _frameNum = msg.frame;
      const originalSlots = _beginLateJoinOriginalWait(msg, mod, bridgeEpoch === _syncQueueEpoch ? bridgePeers : null);
      if (bridgePeers && bridgeEpoch === _syncQueueEpoch && mod?._kn_pre_tick) {
        _restoreLateJoinInputBridge(msg, bridgePeers);
      }
      for (let f = Math.max(0, msg.frame - DELAY_FRAMES); f <= msg.frame + DELAY_FRAMES; f++) {
        if (!_localInputs[f]) _localInputs[f] = KNShared.ZERO_INPUT;
        for (const p of Object.values(_peers)) {
          if (p.slot !== null && p.slot !== undefined) {
            if (originalSlots && (!originalSlots.size || originalSlots.has(p.slot))) continue;
            if (!_remoteInputs[p.slot]) _remoteInputs[p.slot] = {};
            if (!_remoteInputs[p.slot][f]) _remoteInputs[p.slot][f] = KNShared.ZERO_INPUT;
          }
        }
      }

      _syncLog(`late-join loaded at frame ${msg.frame}`);
      _activeRoster = new Set(
        Object.values(_knownPlayers)
          .map((info) => info?.slot)
          .filter((slot) => Number.isInteger(slot) && slot >= 0 && slot < 4),
      );
      if (Number.isInteger(_playerSlot) && _playerSlot >= 0 && _playerSlot < 4) _activeRoster.add(_playerSlot);
      _maskAnnouncedFrame = -1;
      _maskMatchScheduled = true;
      if (_maskSchedule.adopt(msg.controllerMasks, msg.frame)) {
        _syncLog(`late-join: controller masks from the host: ${_maskSchedule.describe()}`);
      } else {
        // The host sends none when the match runs on the immediate rule, and
        // an older host never does: the mask follows each roster at once.
        _maskSchedule.stop();
        _fallBackToImmediateMasks('late-join state without a controller mask schedule');
      }
      _applyControllerPresentMask('late-join-state');
      _releaseMenuStartBarrierAfterLateJoin();
      _startLateJoinInputBootstrap('late-join-state', [..._activeRoster]);
      // On the scheduled rule this page's own input is neutral until it hears
      // the roster that admits it, and below that roster's frame + MASK_LEAD:
      // the other pages hold its tags below the roster frame as absent and
      // run them as absent until they hear it (specs/late_join_input_agreement.qnt).
      _joinHold = _joinRuleScheduled() ? { stateFrame: msg.frame, rosterFrame: -1 } : null;
      if (_joinHold)
        _syncLog(`LATE-JOIN-HOLD own input neutral from f=${msg.frame} until the roster + ${JOIN_HOLD_LEAD}`);

      // Ensure rollback init can proceed — the late joiner missed the
      // host's rb-delay broadcast over DataChannel (sent at game start).
      // Without this, startLockstep sets _rbPendingInit=true and the
      // tick loop is completely gated, causing a black screen.
      const lateJoinDelay = _hostDelayFrom(msg.effectiveDelay);
      // A host from before every page armed the C engine ran a delay of 0 on
      // the old JS path (a solo match it kept through a deploy). Armed here,
      // the two pages would run different engines; stop and say so.
      if (lateJoinDelay === 0 && msg.cEngine !== true) {
        _stopAtStart('old-host', { effectiveDelay: 0 });
        return;
      }
      if (lateJoinDelay >= 0) window._rbHostDelay = lateJoinDelay;
      // The joiner's _frameNum was set to msg.frame above. Set the
      // matching host init frame so tryInitRollback fires immediately
      // instead of waiting RB_INIT_TIMEOUT_MS (3s) for the timeout
      // fallback. doRollbackInit's _kn_set_frame(initFrame) keeps the
      // joiner's C engine aligned with the host on the same simulation
      // frame for input exchange.
      window._rbHostInitFrame = msg.frame;
      _rbTransport = msg.rbTransport === 'dual' || msg.rbTransport === 'unreliable' ? msg.rbTransport : 'reliable';

      startLockstep();
      if (_clearLateJoinGuestPause()) _syncLog('late-join: clearing self pause after state load');

      // Re-establish WebRTC connections to any players whose peer connections
      // failed or are zombied (closed PC but still in _peers). During the
      // pre-lockstep phase, connections may fail (NAT, timing) and either get
      // removed by hardDisconnectPeer (_running was false) or left as zombies
      // by the reconnect timeout (which closes PC but doesn't delete from _peers).
      for (const [sid, info] of Object.entries(_knownPlayers)) {
        const existing = _peers[sid];
        const pcState = existing?.pc?.connectionState;
        const working = !!existing && pcState === 'connected' && existing.dc?.readyState === 'open';
        if (!_needsMeshHeal(sid, working, false)) continue;
        // No working channel to the host now: the host may have ended this
        // serve and run on.
        if (info.slot === 0) _lateJoinLostHost = true;
        // Peer is missing, dead, or has no working DC — clean up and recreate
        if (existing) {
          _syncLog(
            `late-join reconnect: replacing dead peer ${sid} slot=${info.slot} (pc=${pcState} dc=${existing.dc?.readyState ?? 'none'})`,
          );
          try {
            existing.pc.close();
          } catch (_) {}
          // I2: route per-peer cleanup through resetPeerState before
          // dropping the _peers entry.
          resetPeerState(existing.slot, 'late-join-reconnect-replace', { peer: existing, sid });
          delete _peers[sid];
        } else {
          _syncLog(`late-join reconnect: creating peer ${sid} slot=${info.slot}`);
        }
        createPeer(sid, info.slot, true);
        sendOffer(sid, { reconnect: true });
      }

      // Tell host to resume — send via BOTH DC and Socket.IO for reliable
      // delivery. Retry briefly because CSS late-join can race with peer DC
      // replacement/opening; the host side is idempotent per senderSid.
      const sendLateJoinReady = () => {
        for (const p of Object.values(_peers)) {
          if (p.dc?.readyState === 'open') {
            try {
              p.dc.send('late-join-ready');
            } catch (_) {}
          }
        }
        socket.emit('data-message', { type: 'late-join-ready', senderSid: socket.id });
      };
      clearLateJoinReadyRetry();
      sendLateJoinReady();
      let readyAttempts = 1;
      _lateJoinReadyRetryTimer = setInterval(() => {
        if (_phase !== PHASE_RUNNING || readyAttempts >= 20) {
          clearLateJoinReadyRetry();
          return;
        }
        readyAttempts += 1;
        _syncLog(`late-join-ready retry ${readyAttempts}`);
        sendLateJoinReady();
      }, 500);
      _resyncAfterLostHost('late-join state loaded');
    } catch (err) {
      _syncLog(`failed to handle state: ${err}`);
    } finally {
      if (session === _sessionId) _isApplyingLateJoinState = false;
    }
  };

  // -- Guest audio muting + host audio streaming ----------------------------

  // -- Spectator canvas streaming --------------------------------------------

  const isWatching = (peer) => peer.slot === null && peer.dc?.readyState === 'open';

  const detachSpectatorMedia = (peer) => {
    peer._spectatorOffer?.cancel();
    peer._spectatorOffer = null;
    peer._spectatorMedia?.detach();
    peer._spectatorMedia = null;
  };

  const stopSpectatorCapture = () => {
    _spectatorCanvasWait?.cancel();
    _spectatorCanvasWait = null;
    if (!_hostStream) return;
    for (const peer of Object.values(_peers)) {
      if (peer._spectatorMedia?.stream === _hostStream) detachSpectatorMedia(peer);
    }
    // Playback owns the shared audio track; a later viewer still needs it.
    for (const track of _hostStream.getVideoTracks()) track.stop();
    _hostStream = null;
  };

  const createSpectatorStream = () => {
    const canvas = document.querySelector('#game canvas');
    if (!canvas) {
      if (!_spectatorCanvasWait) {
        const wait = window.KNCore.startGroup.startDeadline({
          deadlineMs: 200,
          onDeadline: () => {
            if (_spectatorCanvasWait !== wait) return;
            _spectatorCanvasWait = null;
            startSpectatorStream();
          },
        });
        _spectatorCanvasWait = wait;
      }
      return;
    }

    // Create a smaller capture canvas for efficiency (same as streaming engine)
    const captureCanvas = document.createElement('canvas');
    captureCanvas.width = 640;
    captureCanvas.height = 480;
    const ctx = captureCanvas.getContext('2d');

    // Crop source to 4:3 game area (source may be wider on widescreen displays)
    const TARGET_ASPECT = 4 / 3;
    const computeCrop = () => {
      const sw = canvas.width;
      const sh = canvas.height;
      const srcAspect = sw / sh;
      if (srcAspect > TARGET_ASPECT + 0.01) {
        const cropW = Math.round(sh * TARGET_ASPECT);
        return { sx: Math.round((sw - cropW) / 2), sy: 0, sw: cropW, sh };
      } else if (srcAspect < TARGET_ASPECT - 0.01) {
        const cropH = Math.round(sw / TARGET_ASPECT);
        return { sx: 0, sy: Math.round((sh - cropH) / 2), sw, sh: cropH };
      }
      return { sx: 0, sy: 0, sw, sh };
    };
    let crop = computeCrop();

    const stream = captureCanvas.captureStream(0); // manual frame control
    _hostStream = stream;

    const captureTrack = _hostStream.getVideoTracks()[0];

    // Blit loop: copy emulator canvas to capture canvas every frame
    // Use native rAF (lockstep overrides the global)
    let _lastSrcW = canvas.width;
    let _lastSrcH = canvas.height;
    const blitFrame = () => {
      if (_phase !== PHASE_RUNNING || _hostStream !== stream) return;
      if (!Object.values(_peers).some(isWatching)) {
        stopSpectatorCapture();
        return;
      }
      APISandbox.nativeRAF(blitFrame);
      if (canvas.width !== _lastSrcW || canvas.height !== _lastSrcH) {
        _lastSrcW = canvas.width;
        _lastSrcH = canvas.height;
        crop = computeCrop();
      }
      ctx.drawImage(canvas, crop.sx, crop.sy, crop.sw, crop.sh, 0, 0, 640, 480);
      if (captureTrack.requestFrame) captureTrack.requestFrame();
    };
    blitFrame();

    _syncLog(`spectator capture stream started (640x480, crop: ${crop.sx},${crop.sy} ${crop.sw}x${crop.sh})`);
  };

  const startSpectatorStream = () => {
    if (_playerSlot !== 0 || _phase !== PHASE_RUNNING) return;
    const viewers = Object.entries(_peers).filter(([, peer]) => isWatching(peer));
    if (!viewers.length) {
      stopSpectatorCapture();
      return;
    }
    if (!_hostStream) createSpectatorStream();
    if (!_hostStream) return;
    const audio = _audio?.destNode?.stream.getAudioTracks()[0];
    if (audio && !_hostStream.getAudioTracks().includes(audio)) _hostStream.addTrack(audio);
    for (const [sid, peer] of viewers) {
      let media = peer._spectatorMedia;
      if (!media || media.pc !== peer.pc || media.stream !== _hostStream) {
        detachSpectatorMedia(peer);
        media = peer._spectatorMedia = KNShared.attachSpectatorMedia(peer.pc, _hostStream);
      } else if (audio) {
        media.setAudio(audio).catch((err) => _syncLog(`spectator audio failed: ${err}`));
      }
      if (peer._spectatorOffer?.channel !== peer.dc) offerSpectatorStream(sid, peer, _hostStream);
    }
  };

  function offerSpectatorStream(remoteSid, peer, stream) {
    const { pc, dc } = peer;
    const session = _sessionId;
    peer._spectatorOffer?.cancel();
    const current = () =>
      _sessionId === session &&
      _phase === PHASE_RUNNING &&
      _hostStream === stream &&
      _peers[remoteSid] === peer &&
      peer.pc === pc &&
      peer.dc === dc &&
      isWatching(peer);
    peer._spectatorOffer = {
      channel: dc,
      ...KNShared.startSpectatorOffer(pc, _signalSocket, remoteSid, current, (err) =>
        _syncLog(`renegotiate failed: ${err}`),
      ),
    };
  }

  const showSpectatorVideo = (event, peer) => {
    if (!_guestVideo) {
      _guestVideo = document.createElement('video');
      _guestVideo.id = 'guest-video';
      _guestVideo.autoplay = true;
      _guestVideo.playsInline = true;
      _guestVideo.muted = true; // start muted so autoplay works without gesture
      _guestVideo.disableRemotePlayback = true;
      _guestVideo.setAttribute('playsinline', '');

      const gameDiv = _config?.gameElement || document.getElementById('game');
      if (gameDiv && gameDiv.parentNode) {
        let overlay = document.getElementById('stream-overlay');
        if (!overlay) {
          overlay = document.createElement('div');
          overlay.id = 'stream-overlay';
          overlay.style.cssText =
            'width:100%;max-width:100vw;flex:1 1 0;min-height:0;overflow:hidden;order:1;display:flex;align-items:center;justify-content:center;';
          gameDiv.parentNode.insertBefore(overlay, gameDiv.nextSibling);
        }
        gameDiv.style.display = 'none';
        overlay.appendChild(_guestVideo);
      } else {
        document.body.appendChild(_guestVideo);
      }

      // Unmute after playback starts (user can also click to unmute)
      _guestVideo.addEventListener(
        'playing',
        () => {
          _guestVideo.muted = false;
        },
        { once: true },
      );
    }
    _guestVideo.srcObject = event.streams[0];

    // Minimize jitter buffer for low latency
    try {
      const receivers = peer.pc.getReceivers();
      for (const recv of receivers) {
        if (recv.track?.kind === 'video') {
          if ('playoutDelayHint' in recv) recv.playoutDelayHint = 0;
          if ('jitterBufferTarget' in recv) recv.jitterBufferTarget = 0;
        }
      }
    } catch (_) {}

    setStatus('Spectating...');
  };

  // -- Direct memory input ---------------------------------------------------

  const writeInputToMemory = (player, input) => {
    KNShared.applyInputToWasm(player, input);
  };

  const installNativeInputGuard = () => {
    const gm = window.EJS_emulator?.gameManager;
    const mod = gm?.Module;
    if (!gm || !mod?._simulate_input || mod._kn_netplay_input_guarded) return;

    const rawSimulateInput = mod._simulate_input.bind(mod);
    mod._kn_netplay_simulate_input = rawSimulateInput;
    mod._simulate_input = (player, index, value) => {
      // Any native EmulatorJS path that reaches the WASM input export would
      // bypass the frame-indexed netplay ring. Capture it as local intent and
      // let writeInputToMemory apply it at the agreed frame on every peer.
      if (player === 0) KNState.touchInput[index] = value;
    };

    if (gm.functions?.simulateInput) {
      gm.functions.simulateInput = mod._simulate_input;
    }
    if (gm.simulateInput) {
      gm.simulateInput = mod._simulate_input;
    }

    mod._kn_netplay_input_guarded = true;
    _syncLog('native EJS input guarded behind netplay writer');
  };

  const _broadcastMenuStartReady = () => {
    const msg = `menu-ready:${_frameNum}:${_menuStartLocalScene}`;
    for (const p of getActivePeers()) {
      if (p.dc?.readyState === 'open') {
        try {
          p.dc.send(msg);
        } catch (_) {}
      }
    }
    _menuStartReadyLastBroadcast = performance.now();
  };

  const _menuStartBarrierPending = () => _isSmashRemix() && !_menuStartBarrierReleased;
  const updateMenuStartBarrier = (activePeers, nowMs) => {
    if (!_menuStartBarrierPending()) {
      return { suppressInput: false, freezeFrame: false };
    }

    const sceneCurr = _readSceneCurr();
    const localReady = _isControllableMenuScene(sceneCurr);

    if (localReady && (!_menuStartLocalReady || _menuStartLocalScene !== sceneCurr)) {
      const wasReady = _menuStartLocalReady;
      _menuStartLocalReady = true;
      _menuStartLocalScene = sceneCurr;
      _menuStartReleaseAt = 0;
      _broadcastMenuStartReady();
      _syncLog(`MENU-BARRIER ${wasReady ? 'local-scene' : 'local-ready'} f=${_frameNum} scene=${sceneCurr}`);
    } else if (_menuStartLocalReady && nowMs - _menuStartReadyLastBroadcast >= 500) {
      _broadcastMenuStartReady();
    }

    const expectedPeers = activePeers.filter(
      (p) =>
        p.slot !== null &&
        p.slot !== undefined &&
        p.synthetic !== true &&
        !p.reconnecting &&
        !_isLateJoinActivationGrace(p.slot),
    );
    const allPeersReady = expectedPeers.every((p) => _menuStartReadyPeers[p.slot]?.scene === sceneCurr);
    const allReady = _menuStartLocalReady && allPeersReady;

    if (allReady) {
      if (!_menuStartReleaseAt) {
        _menuStartReleaseAt = nowMs + MENU_START_BARRIER_SETTLE_MS;
        _syncLog(
          `MENU-BARRIER all-ready f=${_frameNum} scene=${sceneCurr} ` +
            `peers=[${expectedPeers.map((p) => `${p.slot}:${_menuStartReadyPeers[p.slot]?.scene}`).join(',')}] ` +
            `settling=${MENU_START_BARRIER_SETTLE_MS}ms`,
        );
      } else if (nowMs >= _menuStartReleaseAt) {
        _menuStartBarrierReleased = true;
        _syncLog(`MENU-BARRIER released f=${_frameNum} scene=${sceneCurr}`);
        return { suppressInput: false, freezeFrame: false };
      }
    }

    return {
      suppressInput: true,
      freezeFrame: false,
    };
  };

  const _releaseMenuStartBarrierAfterLateJoin = () => {
    if (!_isSmashRemix()) return;
    _menuStartBarrierReleased = true;
    _menuStartLocalReady = false;
    _menuStartLocalScene = 0;
    _menuStartReleaseAt = 0;
    _menuStartReadyPeers = {};
    _menuStartReadyLastBroadcast = 0;
    _syncLog(`late-join: menu barrier bypassed after state load at f=${_frameNum}`);
  };

  // -- Frame stepping (rAF interception) -------------------------------------

  const enterManualMode = () => {
    if (_manualMode) return;
    if (_isSpectator) return; // spectators never enter manual mode

    const mod = window.EJS_emulator?.gameManager?.Module;
    if (!mod) return;

    if (!mod._knOnAbortInstalled) {
      const previousOnAbort = mod.onAbort;
      mod.onAbort = (what) => {
        try {
          previousOnAbort?.call(mod, what);
        } finally {
          if (_config) _handleCoreFatal('abort', what);
        }
      };
      mod._knOnAbortInstalled = true;
    }

    // Pause first to invalidate stale runners
    mod.pauseMainLoop();

    if (mod.knSetManualScheduler) {
      _manualSchedulerModule = mod;
      mod.knSetManualScheduler((runner) => {
        _pendingRunner = runner;
      });
    } else {
      // Older cores expose only the rAF runner. Leave unrelated UI callbacks alone.
      APISandbox.overrideRAF((cb) => {
        if (!KNShared.isMainLoopRunner(cb)) return APISandbox.nativeRAF(cb);
        _pendingRunner = cb;
        return -999;
      });
    }

    // Resume to capture fresh runner
    mod.resumeMainLoop();

    // Block any pause attempt for the duration of lockstep. Pauses cause
    // peer divergence: the lockstep tick advances _frameNum every ~16ms
    // regardless, but a paused emulator skips retro_run, so peer A's game
    // state falls behind peer B's by however many frames pass before the
    // pointerdown unpause path recovers the rAF chain. Random char/stage
    // selection happens later from a now-diverged RNG state.
    //
    // Pauses can come from: EJS togglePlaying (accidental pause-button
    // click in the auto-shown menu bar), gameManager.toggleMainLoop(0),
    // RetroArch focus-loss pause_nonactive, or cmd_pause. Block all
    // paths; allow toggleMainLoop(1) / cmd_unpause for our recovery.
    const ejs = window.EJS_emulator;
    const gm = ejs?.gameManager;
    if (gm && !gm._knOriginalToggleMainLoop) {
      gm._knOriginalToggleMainLoop = gm.toggleMainLoop.bind(gm);
      gm.toggleMainLoop = (arg) => {
        if (arg === 0) {
          _syncLog('blocked gameManager.toggleMainLoop(0)');
          return;
        }
        return gm._knOriginalToggleMainLoop(arg);
      };
    }
    if (ejs && !ejs._knOriginalPause) {
      ejs._knOriginalPause = ejs.pause;
      ejs._knOriginalTogglePlaying = ejs.togglePlaying;
      ejs.pause = () => {
        _syncLog('blocked EJS.pause()');
      };
      ejs.togglePlaying = () => {
        _syncLog('blocked EJS.togglePlaying()');
      };
    }
    if (mod._cmd_pause && !mod._knOriginalCmdPause) {
      mod._knOriginalCmdPause = mod._cmd_pause;
      mod._cmd_pause = () => {
        _syncLog('blocked mod._cmd_pause()');
      };
    }
    if (mod._cmd_toggle_pause && !mod._knOriginalCmdTogglePause) {
      mod._knOriginalCmdTogglePause = mod._cmd_toggle_pause;
      mod._cmd_toggle_pause = () => {
        _syncLog('blocked mod._cmd_toggle_pause()');
      };
    }

    _manualMode = true;
    _syncLog('entered manual mode');
  };

  const recaptureManualRunner = (mod, reason) => {
    if (!mod) return;
    try {
      mod.pauseMainLoop?.();
      mod.resumeMainLoop?.();
      if (mod.updateMemoryViews) {
        mod.updateMemoryViews();
      } else if (mod._emscripten_notify_memory_growth) {
        mod._emscripten_notify_memory_growth(0);
      }
      _syncLog(`manual runner recaptured after ${reason}`);
    } catch (e) {
      _syncLog(`manual runner recapture failed after ${reason}: ${e}`);
    }
  };

  const loadStateAtStartBoundary = (gm, bytes, reason, passes = 1) => {
    const mod = gm?.Module;
    if (!gm || !mod || !bytes) return false;
    _clearPendingCInputs(`${reason}:pre-load`);
    const stateBytes = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const lt0 = performance.now();
    let method = 'gm.loadState';
    let result = 0;

    if (mod._kn_load_state_immediate && mod._malloc && mod._free && mod.HEAPU8) {
      method = 'kn_load_state_immediate';
      const statePtr = mod._malloc(stateBytes.length);
      if (!statePtr) {
        _syncLog(`FATAL: ${reason} state malloc failed (${stateBytes.length} bytes)`);
        return false;
      }
      try {
        mod.HEAPU8.set(stateBytes, statePtr);
        for (let i = 0; i < passes; i++) {
          result = mod._kn_load_state_immediate(statePtr, stateBytes.length);
        }
      } finally {
        mod._free(statePtr);
      }
    } else {
      for (let i = 0; i < passes; i++) {
        gm.loadState(stateBytes);
        if (mod._task_queue_check) mod._task_queue_check();
      }
    }

    recaptureManualRunner(mod, reason);
    _clearPendingCInputs(`${reason}:post-load`);
    const lt1 = performance.now();
    _syncLog(
      `${reason}: ${method} passes=${passes} result=${result} ` +
        `bytes=${Math.round(stateBytes.length / 1024)}KB ms=${(lt1 - lt0).toFixed(1)}`,
    );
    return true;
  };

  const loadKnSyncStateAtStartBoundary = (gm, bytes, reason) => {
    const mod = gm?.Module;
    if (!gm || !mod || !bytes || !mod._kn_sync_write || !mod._malloc || !mod._free || !mod.HEAPU8) return false;
    _clearPendingCInputs(`${reason}:pre-kn-sync`);
    const stateBytes = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const lt0 = performance.now();
    const statePtr = mod._malloc(stateBytes.length);
    if (!statePtr) {
      _syncLog(`FATAL: ${reason} kn-sync malloc failed (${stateBytes.length} bytes)`);
      return false;
    }
    let result = -1;
    let stage = 'pre-set';
    try {
      stage = 'heapu8.set';
      mod.HEAPU8.set(stateBytes, statePtr);
      stage = 'kn_sync_write';
      result = mod._kn_sync_write(statePtr, stateBytes.length);
      stage = 'post-write';
    } catch (e) {
      const dSec = mod._kn_get_diag_ksw_section ? mod._kn_get_diag_ksw_section() : -1;
      const dOff = mod._kn_get_diag_ksw_offset ? mod._kn_get_diag_ksw_offset() : -1;
      _syncLog(
        `KN-SYNC-WRITE-THREW ${reason} stage=${stage} bytes=${stateBytes.length} ` +
          `heapBuf=${mod.HEAPU8?.buffer?.byteLength ?? '?'} ` +
          `lastSection=${dSec} lastOffset=${dOff} ` +
          `${e?.name || 'Error'}: ${e?.message || e}`,
      );
      console.error('[lockstep] kn_sync_write threw:', e);
      return false;
    } finally {
      try {
        mod._free(statePtr);
      } catch (_) {}
    }
    try {
      recaptureManualRunner(mod, reason);
      _clearPendingCInputs(`${reason}:post-kn-sync`);
    } catch (e) {
      _syncLog(`KN-SYNC-RECAPTURE-THREW ${reason} ${e?.name || 'Error'}: ${e?.message || e}`);
      console.error('[lockstep] post kn_sync_write recapture threw:', e);
      return false;
    }
    const lt1 = performance.now();
    _syncLog(
      `${reason}: kn_sync_write result=${result} bytes=${Math.round(stateBytes.length / 1024)}KB ms=${(lt1 - lt0).toFixed(1)}`,
    );
    return result === 0;
  };

  let _hasForkedCore = false; // true if Module exports kn_set_deterministic

  // ── R2: no silent no-ops during rollback replay ────────────────────────
  // If a tick lands with no way to actually step the emulator, kn_post_tick
  // would still advance rb.frame, producing a Frankenstein state with
  // frozen emulation. Per §Core principle: log-loud-and-continue. No resync
  // recovery. See docs/netplay-invariants.md §R2. Shared by both "no
  // runner at all" (top of stepOneFrame) and "stale runner exhausted the
  // retry" (#62, below) paths so the R2 semantics stay identical either way.
  const _logReplayNoRun = () => {
    if (!(_useCRollback && _rbReplayLogged)) return;
    const mod = window.EJS_emulator?.gameManager?.Module;
    const rbFrame = mod?._kn_get_frame?.() ?? -1;
    const replayRemaining = mod?._kn_get_replay_depth?.() ?? -1;
    _syncLog(
      `REPLAY-NORUN f=${_frameNum} rbFrame=${rbFrame} ` +
        `replayRemaining=${replayRemaining} tick=${performance.now().toFixed(1)}`,
    );
    if (_diagnosticOptions.devBuild) {
      throw new Error('REPLAY-NORUN: stepOneFrame did not emulate during replay');
    }
  };

  // Pre-runner setup for a single frame: frame time, relative-cycle
  // baseline, C-level frame time/event-queue/interrupt-drain calls, trace
  // tagging, and the synthetic-abort test hook. Factored out of stepOneFrame
  // so the #62 stale-runner retry below can redo this setup for the SAME
  // frame before re-invoking the runner — these calls set up the frame the
  // runner is about to advance, so a re-step without redoing them would
  // advance against stale frame-time/event-queue state.
  const _prepareFrameStep = (frameTimeMs) => {
    window._kn_frameTime = frameTimeMs;

    // On first lockstep frame, switch from flat time to relative cycle counter.
    // Captures current cycle count as baseline — subtracts transition divergence.
    if (_hasForkedCore && !window._kn_useRelativeCycles && _frameNum === 0) {
      const cycleModule = window.EJS_emulator?.gameManager?.Module;
      if (cycleModule?._kn_get_cycle_time_ms) {
        window._kn_cycleStart = cycleModule._kn_get_cycle_time_ms();
        window._kn_cycleBase = frameTimeMs;
        window._kn_useRelativeCycles = true;
        _syncLog(`switched to relative cycle counter at ${window._kn_cycleStart.toFixed(1)}ms`);
      }
    }

    // C-level: always update frame time (kn_deterministic_mode stays ON)
    if (_hasForkedCore) {
      const frameModule = window.EJS_emulator?.gameManager?.Module;
      if (frameModule?._kn_set_frame_time) {
        frameModule._kn_set_frame_time(frameTimeMs);
      }
      if (frameModule?._kn_normalize_event_queue && frameModule?._kn_get_normalize_events?.()) {
        frameModule._kn_normalize_event_queue();
      }
      if (frameModule?._kn_drain_pending_interrupts && frameModule?._kn_get_drain_interrupts?.()) {
        frameModule._kn_drain_pending_interrupts();
      }
    }

    // Tag interrupt trace entries with current frame when trace logging is enabled.
    if (_hasForkedCore && _knTraceDiagnostics) {
      const trMod = window.EJS_emulator?.gameManager?.Module;
      if (trMod?._kn_int_trace_set_frame) trMod._kn_int_trace_set_frame(_frameNum);
    }

    if (_isLocalDev && _forceAbortFrame >= 0 && _frameNum >= _forceAbortFrame) {
      const mod = window.EJS_emulator?.gameManager?.Module;
      mod.abort('synthetic knForceAbort');
    }
  };

  let _staleRunnerLastLogAt = 0;

  // A blocker or skipped iteration can reschedule without entering the core.
  // On the patched core, require native dispatch and CP0 progress when available.
  const _runCapturedRunner = (frameTimeMs) => {
    const runner = _pendingRunner;
    _pendingRunner = null;
    _prepareFrameStep(frameTimeMs);
    const cycleMod = _hasForkedCore ? window.EJS_emulator?.gameManager?.Module : null;
    const hasCycleCheck = !!cycleMod?._kn_get_cycle_time_ms;
    const cycleBefore = hasCycleCheck ? cycleMod._kn_get_cycle_time_ms() : null;
    const dispatched = runner(frameTimeMs);
    const cycleAfter = hasCycleCheck ? cycleMod._kn_get_cycle_time_ms() : null;
    if (_manualSchedulerModule) {
      return dispatched === true && (!hasCycleCheck || cycleAfter !== cycleBefore) ? 'emulated' : 'stale';
    }
    const rescheduled = !!_pendingRunner;
    return KNShared.classifyRunnerStep(rescheduled, cycleBefore, cycleAfter);
  };

  const stepOneFrame = () => {
    if (!_pendingRunner) {
      // Try to recapture immediately. If we wait for the pointerdown retry
      // chain to find this (75/250/750/1500ms), the lockstep tick has
      // already advanced _frameNum many times while the emulator was
      // frozen — that's the peer-divergence path observed in production
      // (host log showed `manual runner recaptured after focus+750ms`,
      // i.e. ~45 frames of skew). The recapture here happens before the
      // step, so this frame is emulated with no skew; a runner that is
      // present but stale is caught after the call (see
      // _runCapturedRunner / #62).
      if (_manualMode && !_isSpectator) {
        const recapMod = window.EJS_emulator?.gameManager?.Module;
        if (recapMod) recaptureManualRunner(recapMod, 'stepOneFrame:no-runner');
      }
    }
    if (!_pendingRunner) {
      _logReplayNoRun();
      return false;
    }
    // MF6: mark WASM step active so TICK-STUCK watchdog can
    // attribute a stall to the WASM side if the frame counter is
    // stuck while this flag is true. Cleared in the return path
    // below (no try/finally — the runner is synchronous; if it
    // throws, the exception propagates and the tick interval keeps
    // firing new ticks which will clear the flag on re-entry).
    _wasmStepActive = true;

    const frameTimeMs = (_frameNum + 1) * 16.666666666666668;
    let outcome = _runCapturedRunner(frameTimeMs);

    if (outcome === 'stale' && (!_manualSchedulerModule || !_pendingRunner)) {
      // The runner did not emulate: it was stale (see _runCapturedRunner
      // above) and this peer would otherwise count an unemulated frame —
      // exactly the #62 click-during-match desync. Recapture and re-step
      // the SAME frame once before giving up.
      const nowMs = window.APISandbox?.nativePerfNow ? window.APISandbox.nativePerfNow() : performance.now();
      if (nowMs - _staleRunnerLastLogAt >= 1000) {
        _staleRunnerLastLogAt = nowMs;
        _syncLog(`STEP-STALE-RUNNER f=${_frameNum} — runner did not emulate; recapturing and re-stepping`);
      }
      const mod = window.EJS_emulator?.gameManager?.Module;
      if (mod) recaptureManualRunner(mod, 'stepOneFrame:stale-runner');
      outcome = _pendingRunner ? _runCapturedRunner(frameTimeMs) : 'stale';
    }

    if (outcome === 'stale') {
      // Still did not emulate after one recapture+retry. Do not count this
      // frame — return false so _runStepOneFrame's STEP-NORUN path (and,
      // during replay, R2's REPLAY-NORUN logging below) handle it exactly
      // like the no-runner-at-all case; kn_post_tick is skipped upstream.
      _wasmStepActive = false;
      _logReplayNoRun();
      return false;
    }

    // Periodic gameplay images honor the shared preference and URL opt-outs.
    if (_knScreenshots() && _frameNum > 0 && _frameNum % _diag.SCREENSHOT_INTERVAL === 0) {
      _diag.captureAndSendScreenshot();
    }
    // Heavier per-frame readbacks (event-queue hash, interrupt trace) are
    // opt-in via ?kndiag=deep — they cause visible stalls in cross-engine
    // stress tests.
    if (_knRuntimeDiagnostics && _frameNum > 0 && _frameNum % _diag.SCREENSHOT_INTERVAL === 0) {
      // Log event queue hash + interrupt trace for cross-peer comparison
      const eqMod = window.EJS_emulator?.gameManager?.Module;
      if (eqMod?._kn_eventqueue_hash) {
        const eqH = (eqMod._kn_eventqueue_hash() >>> 0).toString(16);
        _syncLog(`EQ-HASH f=${_frameNum} eq=${eqH}`);
      }
      // Log event queue normalization quantization data
      if (eqMod?._kn_eq_norm_get_count) {
        const normCount = eqMod._kn_eq_norm_get_count();
        if (normCount > 0) {
          const normPtr = eqMod._kn_eq_norm_get_log();
          const intNames = { 1: 'VI', 4: 'CHK', 8: 'SI', 16: 'PI', 64: 'AI', 128: 'SP', 256: 'DP' };
          const entries = [];
          for (let qi = 0; qi < normCount && qi < 16; qi++) {
            // struct: int type (4), uint32 raw_rel (4), uint32 quant_rel (4) = 12 bytes
            const base = (normPtr >> 2) + qi * 3;
            const type = eqMod.HEAP32[base];
            const rawRel = eqMod.HEAPU32[base + 1];
            const quantRel = eqMod.HEAPU32[base + 2];
            const delta = rawRel - quantRel;
            const name = intNames[type] || type.toString();
            entries.push(`${name}:${rawRel}→${quantRel}(Δ${delta})`);
          }
          _syncLog(`EQ-QUANT f=${_frameNum} n=${normCount} ${entries.join(' ')}`);
        }
      }
      // Dump interrupt trace: which interrupts fired since last dump
      if (eqMod?._kn_int_trace_get_count) {
        const n = eqMod._kn_int_trace_get_count();
        if (n > 0) {
          const ptr = eqMod._kn_int_trace_get_buf();
          const intNames = {
            1: 'VI',
            2: 'CMP',
            4: 'CHK',
            8: 'SI',
            16: 'PI',
            32: 'SPC',
            64: 'AI',
            128: 'SP',
            256: 'DP',
            2048: 'RSP',
          };
          const entries = [];
          const limit = Math.min(n, 256);
          for (let i = 0; i < limit; i++) {
            const base = (ptr >> 2) + i * 2; // 8 bytes per entry = 2 uint32s
            const w0 = eqMod.HEAPU32[base];
            const w1 = eqMod.HEAPU32[base + 1];
            const type = w0 & 0xff;
            const deferred = (w0 >> 8) & 0xff;
            const frameLo = (w0 >> 16) & 0xffff;
            const count = w1;
            const name = intNames[type] || type.toString(16);
            entries.push(`${name}${deferred ? 'd' : ''}@${count}`);
          }
          _syncLog(`INT-TRACE f=${_frameNum} n=${n} ${entries.join(' ')}`);
          eqMod._kn_int_trace_enable(1); // reset for next period
        }
      }
      // Input hash: FNV-1a over all inputs (local + remote) for last 300 frames.
      // Compare across peers to definitively prove whether inputs match.
      {
        const startF = _frameNum - _diag.SCREENSHOT_INTERVAL;
        let ih = 2166136261 >>> 0;
        const slots = [
          _playerSlot,
          ...Object.values(_peers)
            .filter((p) => p.slot != null)
            .map((p) => p.slot),
        ].sort();
        for (let f = startF; f < _frameNum; f++) {
          for (const s of slots) {
            let inp = null;
            if (s === _playerSlot) {
              inp = _localInputs[f];
            } else {
              inp = _remoteInputs[s]?.[f];
            }
            const b = inp?.buttons ?? 0;
            const lx = inp?.lx ?? 0;
            const ly = inp?.ly ?? 0;
            ih = (ih ^ (b & 0xff)) >>> 0;
            ih = Math.imul(ih, 16777619) >>> 0;
            ih = (ih ^ ((b >> 8) & 0xff)) >>> 0;
            ih = Math.imul(ih, 16777619) >>> 0;
            ih = (ih ^ (lx & 0xff)) >>> 0;
            ih = Math.imul(ih, 16777619) >>> 0;
            ih = (ih ^ (ly & 0xff)) >>> 0;
            ih = Math.imul(ih, 16777619) >>> 0;
          }
        }
        _syncLog(
          `INPUT-HASH f=${_frameNum} range=${startF}-${_frameNum} slots=${slots.join(',')} hash=${(ih >>> 0).toString(16)}`,
        );
      }
    }

    // Force GL composite via real rAF no-op. Full-headless replay deliberately
    // defers this to replay end so rollback frames avoid repeated composites.
    if (!_rbFullHeadlessActive) APISandbox.nativeRAF(() => {});
    _wasmStepActive = false;
    return true;
  };

  const _refreshRunnerAfterRollbackRestore = (tickMod) => {
    // ── R1: runner continuity across rollback restore ─────────────────
    // kn_pre_tick's rollback branch calls retro_unserialize directly,
    // which invalidates the Emscripten rAF runner captured by JS's
    // overrideRAF interceptor. Without re-capture, stepOneFrame in replay
    // is a silent no-op and the replay never runs.
    // The loadState path at line ~8221 already does this; we mirror
    // here for the C-level rollback path.
    // See docs/netplay-invariants.md §R1.
    if (!tickMod?._kn_rollback_did_restore?.()) return;
    const gm = window.EJS_emulator?.gameManager;
    if (gm?.Module) {
      const t0 = performance.now();
      gm.Module.pauseMainLoop();
      gm.Module.resumeMainLoop();
      if (gm.Module.updateMemoryViews) {
        gm.Module.updateMemoryViews();
      } else if (gm.Module._emscripten_notify_memory_growth) {
        gm.Module._emscripten_notify_memory_growth(0);
      }
      const dt = performance.now() - t0;
      if (RB_FULL_HEADLESS_DURING_REPLAY || dt >= 2) {
        _syncLog(`RB-RUNNER-REFRESH ms=${dt.toFixed(3)} headless=${_rbFullHeadlessActive ? 1 : 0}`);
      }
    }
  };

  const _runCReplayFrame = (tickMod) => {
    // C wrote inputs + saved state for the replay frame. JS now steps
    // the emulator via stepOneFrame() — the SAME code path as normal play.
    // Pre-frame setup (reset audio, RNG sync) must match the normal path
    // exactly — setup_frame() was removed from C to avoid double-calling
    // normalize/reset which caused progressive state divergence.
    //
    // CRITICAL: sync _frameNum with C's rb.frame BEFORE stepOneFrame().
    // On the first replay frame of a rollback, _frameNum is still the
    // pre-rollback value while C has already rewound rb.frame to the
    // rollback target. stepOneFrame() uses _frameNum for frame time
    // and event queue normalization. If _frameNum is wrong, each peer
    // applies a DIFFERENT wrong frame time to the same logical frame
    // (because each detects the misprediction at a different absolute
    // frame), causing event queue divergence that never recovers.
    _frameNum = tickMod._kn_get_frame();
    KNState.frameNum = _frameNum;
    if (tickMod._kn_reset_audio) {
      tickMod._kn_reset_audio();
      _resetAudioCallsSinceRb++;
    }
    _syncRNGSeed(tickMod, _frameNum);
    // A step that did not run (or threw) must not advance the C frame —
    // return false so the caller stops the burst and retries next tick.
    _recordCheckpointStep(tickMod);
    if (!_runStepOneFrame('replay')) return false;
    _syncRNGSeed(tickMod, _frameNum);
    // Replay audio was generated to keep emulator state faithful, but it
    // is intentionally not fed to WebAudio from the replay branch. The
    // next normal frame reset drops any leftover replay PCM without
    // making final-frame diagnostics look like the core never produced
    // samples.
    const newFrame = tickMod._kn_post_tick();
    _frameNum = newFrame;
    KNState.frameNum = _frameNum;
    // KNDesync.tick is intentionally skipped on replay frames. Each
    // invocation does ~63 WASM hash calls (21 field hashes for the
    // current digest + 42 pre/post replay-meta hashes) plus up to a
    // 64×21×2 trajectory-divergence scan. Measured at ~5ms/step on the
    // demo path — enough to push burst≥2 replay ticks past the 16.6ms
    // vsync budget and produce the visible stutter at rollback frequency.
    // The trajectory analysis only needs to fire once after replay
    // completes; the next normal tick's KNDesync.tick picks up the new
    // last-replay frame via _kn_get_last_replay_*.
    return true;
  };

  const _setReplayRdpSkip = (tickMod, enable, reason = '') => {
    if (!tickMod?._kn_set_skip_rdp_replay) return;
    const next = !!enable && RB_SKIP_RDP_DURING_REPLAY;
    if (_rbRdpSkipActive === next) return;
    try {
      tickMod._kn_set_skip_rdp_replay(next ? 1 : 0);
      _rbRdpSkipActive = next;
      _syncLog(`REPLAY-RDP-SKIP ${next ? 'on' : 'off'}${reason ? ` ${reason}` : ''}`);
    } catch (e) {
      _syncLog(`REPLAY-RDP-SKIP failed: ${e?.message || e}`);
    }
  };

  const _setReplayAudioOutputSkip = (tickMod, enable, reason = '') => {
    if (!tickMod?._kn_set_skip_audio_output) return;
    const next = !!enable && RB_SKIP_AUDIO_OUTPUT_DURING_REPLAY;
    if (_rbAudioOutputSkipActive === next) return;
    try {
      tickMod._kn_set_skip_audio_output(next ? 1 : 0);
      _rbAudioOutputSkipActive = next;
      if (next) _rbAudioOutputSkipEnableCount++;
      else _rbAudioOutputSkipDisableCount++;
      _syncLog(`REPLAY-AUDIO-OUTPUT-SKIP ${next ? 'on' : 'off'}${reason ? ` ${reason}` : ''}`);
    } catch (e) {
      _syncLog(`REPLAY-AUDIO-OUTPUT-SKIP failed: ${e?.message || e}`);
    }
  };

  const _forceReplayEndComposite = (reason = '') => {
    const t0 = performance.now();
    try {
      APISandbox.nativeRAF(() => {});
      const dt = performance.now() - t0;
      if (RB_FULL_HEADLESS_DURING_REPLAY) {
        _syncLog(`REPLAY-END-COMPOSITE scheduleMs=${dt.toFixed(3)}${reason ? ` ${reason}` : ''}`);
      }
    } catch (e) {
      _syncLog(`REPLAY-END-COMPOSITE failed: ${e?.message || e}`);
    }
  };

  const _setReplayFullHeadless = (tickMod, enable, reason = '') => {
    if (!tickMod?._kn_set_headless) return;
    const next = !!enable && RB_FULL_HEADLESS_DURING_REPLAY;
    if (_rbFullHeadlessActive === next) return;
    try {
      tickMod._kn_set_headless(next ? 1 : 0);
      _rbFullHeadlessActive = next;
      _syncLog(`REPLAY-FULL-HEADLESS ${next ? 'on' : 'off'}${reason ? ` ${reason}` : ''}`);
      if (!next) _forceReplayEndComposite(reason || 'headless-off');
    } catch (e) {
      _syncLog(`REPLAY-FULL-HEADLESS failed: ${e?.message || e}`);
    }
  };

  const _finishCReplay = (tickMod) => {
    if (!_rbReplayLogged) {
      _setReplayFullHeadless(tickMod, false, 'finish-noop');
      _setReplayRdpSkip(tickMod, false, 'finish-noop');
      _setReplayAudioOutputSkip(tickMod, false, 'finish-noop');
      return;
    }
    _setReplayFullHeadless(tickMod, false, 'finish');
    _setReplayRdpSkip(tickMod, false, 'finish');
    _setReplayAudioOutputSkip(tickMod, false, 'finish');
    _hideRollbackVisualFreeze();
    // Replay finished — log this page's hashes of the frame it caught up
    // to. Local only: that frame can still be rolled back, so it is not
    // sent for RB-CHECK; the frame is compared once it is a rollback window
    // old (rb-final, web/src/rb-check.ts). gameplay_hash hashes ONLY
    // game-relevant RDRAM addresses (damage, stocks, timer, RNG).
    const hashFrame = _frameNum;
    const gpHash = tickMod._kn_gameplay_hash?.(hashFrame) ?? 0;
    const gameHash = _knDeepDiagnostics ? (tickMod._kn_game_state_hash?.(hashFrame) ?? 0) : 0;
    const fullHash = _knDeepDiagnostics ? (tickMod._kn_full_state_hash?.(hashFrame) ?? 0) : 0;
    const hiddenFpDone = _knDeepDiagnostics ? (tickMod._kn_get_hidden_state_fingerprint?.() ?? 0) : 0;
    const sfStateDone = _knDeepDiagnostics ? (tickMod._kn_get_softfloat_state?.() ?? 0) : 0;
    const taintedCountDone = _knDeepDiagnostics ? (tickMod._kn_get_tainted_block_count?.() ?? 0) : 0;
    const rbCheckGameplay = _isRbCheckGameplayPhase();
    _syncLog(
      `C-REPLAY done: caught up at f=${_frameNum} gp=0x${gpHash.toString(16)} game=0x${gameHash.toString(16)} full=0x${fullHash.toString(16)} hidden=0x${hiddenFpDone.toString(16)} sf=0x${sfStateDone.toString(16)} taint=${taintedCountDone}`,
    );
    // Compare to pre-rollback hash captured at C-REPLAY start. If the
    // gameplay-hash addresses (player positions, animations, stocks,
    // timer, RNG, etc) match pre/post then this rollback was a visual
    // no-op — the user's screen had the right content already and the
    // legacy paint-last-replay-frame would have re-painted the same
    // pixels. Tracked here for telemetry; the burst-loop suppression
    // above already skips the redundant paint regardless.
    {
      const preH = _rollbackPreHash >>> 0;
      const postLiveH = (tickMod._kn_live_gameplay_hash?.() ?? 0) >>> 0;
      const haveBoth = preH !== 0 && postLiveH !== 0 && _rollbackPreHashFrame >= 0;
      if (haveBoth) {
        if (preH === postLiveH) {
          _rollbackHashEqualCount++;
          _syncLog(`C-REPLAY-VISUAL-NOOP f=${hashFrame} gp=0x${preH.toString(16)} pre==post`);
        } else {
          _rollbackHashDifferCount++;
          if (_rollbackHashDifferCount + _rollbackHashEqualCount <= 4) {
            _syncLog(
              `C-REPLAY-VISUAL-DIFFER f=${hashFrame} pre=0x${preH.toString(16)} post=0x${postLiveH.toString(16)}`,
            );
          }
        }
      } else {
        _rollbackHashUnknownCount++;
      }
    }
    _rollbackPreHashFrame = -1;
    // Log the hashes of the FIRST frame after the replay on the next tick
    // too (RB-POST-RB; tools/analyze_match.py compares it with this line).
    _rbPendingPostRollbackHash = rbCheckGameplay;
    _rbReplayLogged = false;
    _lastReplayRemaining = 0;
    _lastRollbackDoneFrame = _frameNum;
    _resetAudioCallsSinceRb = 0;
    if (tickMod._kn_set_skip_rsp_audio) tickMod._kn_set_skip_rsp_audio(0);
  };

  const _prepareCReplayFrame = (tickMod, localInput, frameAdvForC) => {
    let next = tickMod._kn_pre_tick(
      localInput.buttons,
      localInput.lx,
      localInput.ly,
      localInput.cx,
      localInput.cy,
      frameAdvForC,
    );
    _refreshRunnerAfterRollbackRestore(tickMod);
    _frameNum = tickMod._kn_get_frame();
    KNState.frameNum = _frameNum;
    const depth = tickMod._kn_get_replay_depth?.() ?? 0;
    if (depth > 0 && next !== 2) {
      const rbFrame = tickMod._kn_get_frame?.() ?? -1;
      _syncLog(
        `RB-INVARIANT-FIXUP f=${_frameNum} replayDepth=${depth} ` +
          `catchingUp=${next} rbFrame=${rbFrame} tick=${performance.now().toFixed(1)} — forcing replay step`,
      );
      next = 2;
    }
    return next;
  };

  let _stepNoRunLastLogAt = 0;
  // The host dropped this page from the match (`dropped:<reason>`): it joins
  // again late, onto the host's state, through the transition a page left out
  // of the start takes (session leftOutOfStart: running -> lateJoinStarting;
  // the engine is stopped and started again as a late joiner).
  // specs/drop_is_final.qnt.
  const _endMatchDropped = (reason) => {
    if (_droppedByHost) return;
    _droppedByHost = true;
    _syncLog(`DROPPED-BY-HOST reason=${reason} f=${_frameNum} — joining again late`);
    KNEvent('desync', `dropped by the host (${reason})`, { kind: 'dropped-by-host', reason, frame: _frameNum });
    _config?.onToast?.(
      reason === 'desync'
        ? 'The host could not keep this game in sync: joining again'
        : reason === 'lost-host'
          ? 'Lost the connection to the host: joining again'
          : 'The host dropped this page: joining again',
    );
    // Out of this channel's message handler first: the late join stops this
    // engine.
    queueMicrotask(() => _config?.onLeftOutOfStart?.());
  };
  const _notifyCoreFatal = (message) => {
    _stopCanvasCadence();
    _finishQualityWindow();
    try {
      _config?.onFatal?.(message);
    } catch (cbErr) {
      console.error('[lockstep] onFatal callback threw:', cbErr);
    }
  };
  // A WASM trap leaves the core mid-frame with inconsistent state. Running
  // on would silently diverge, so stop the match and surface the failure.
  const _handleCoreFatal = (branch, e) => {
    if (_coreFatalError) return;
    if (typeof _config !== 'undefined' && _config?.matchReturn && !_config.matchReturn.playing)
      _returnFailed('Emulator could not resume');
    _coreFatalError = true;
    // Restore wall-clock timestamps after a mid-step abort.
    _inDeterministicStep = false;
    const detail = `${e?.message || e}`.slice(0, 200);
    _syncLog(`FATAL-CORE-ABORT branch=${branch} f=${_frameNum} — WASM core trapped, ending match: ${detail}`);
    KNEvent('wasm-fail', `core aborted (${branch}) f=${_frameNum}`, { branch, frame: _frameNum, detail });
    _phase = PHASE_STOPPED;
    _checkStateTransition();
    _stopTickPump();
    _notifyCoreFatal();
  };

  // The match cannot start on this page: its core lacks the C engine, or it
  // never heard the host's delay, or the host started at another frame.
  // Nothing else runs a match, so the page stops and says so, and the other
  // players drop it at the input deadline, as they drop a page whose core
  // trapped (specs/engine_start.qnt).
  const START_FAIL_MESSAGES = {
    core: "This page's emulator can't run online play.",
    'old-host':
      "The match couldn't start: the host is on an older version of the site. Ask them to reload the page, then rejoin.",
    'no-host': "The match couldn't start: no word from the host. Reload the page to rejoin the match.",
    'start-frame':
      "The match couldn't start: this page and the host disagree on where it begins. Reload the page to rejoin the match.",
  };
  const _stopAtStart = (reason, detail = {}) => {
    if (_coreFatalError) return;
    if (typeof _config !== 'undefined' && _config?.matchReturn && !_config.matchReturn.playing)
      _returnFailed('Emulator could not resume');
    // As after a trap: only a reload starts this page again.
    _coreFatalError = true;
    let message = START_FAIL_MESSAGES[reason] || START_FAIL_MESSAGES['no-host'];
    if (reason === 'core') {
      message += KNState.isLocalHost
        ? ' Reloading will end this match and return everyone to the room for a new game.'
        : ' Reload the page to rejoin the match.';
    }
    // A later start on this page (a late join) shows this again, not a crash.
    _coreFatalMessage = message;
    _syncLog(`START-FAIL reason=${reason} f=${_frameNum} ${JSON.stringify(detail)}`);
    KNEvent('start-fail', `match could not start (${reason})`, { reason, frame: _frameNum, ...detail });
    _phase = PHASE_STOPPED;
    _checkStateTransition();
    _stopTickPump();
    _notifyCoreFatal(message);
  };

  const _runStepOneFrame = (branch) => {
    const maskFrame = _applyControllerMaskForStep(branch);
    _inDeterministicStep = true;
    try {
      const stepped = stepOneFrame();
      if (stepped && maskFrame >= 0) _maskSchedule.ran(maskFrame);
      if (!stepped) {
        const nowMs = window.APISandbox?.nativePerfNow ? window.APISandbox.nativePerfNow() : performance.now();
        if (nowMs - _stepNoRunLastLogAt >= 1000) {
          _stepNoRunLastLogAt = nowMs;
          _syncLog(
            `STEP-NORUN f=${_frameNum} branch=${branch} ` +
              `manual=${_manualMode} pending=${!!_pendingRunner} wasmActive=${_wasmStepActive}`,
          );
        }
      }
      return stepped;
    } catch (e) {
      _inDeterministicStep = false;
      _wasmStepActive = false;
      _syncLog(_formatStepThrew(branch, e));
      console.error(`[lockstep] stepOneFrame threw (${branch}):`, e);

      const msg = `${e?.message || e}`;
      if (msg.includes('Aborted(') || (typeof WebAssembly !== 'undefined' && e instanceof WebAssembly.RuntimeError)) {
        _handleCoreFatal(branch, e);
      } else {
        // A JS exception escaped the frame; retained STEP-THREW logs show whether these need to be fatal.
        const mod = window.EJS_emulator?.gameManager?.Module;
        if (mod) recaptureManualRunner(mod, `stepOneFrame:${branch}:throw`);
      }
      return false;
    } finally {
      _inDeterministicStep = false;
    }
  };

  // -- True lockstep tick loop -----------------------------------------------
  //
  // Strategy: setInterval(tick, 16) for ~60fps. We never use rAF for the
  // game loop (background tabs would throttle it). Each tick:
  //   1. Send local input for current frame to ALL peers
  //   2. Check if ALL active player peers have input for the apply frame
  //   3. If not, stall (return early, retry via setTimeout(1))
  //   4. Write ALL players' inputs to Wasm memory
  //   5. Step exactly one frame
  //   6. Increment frame counter

  // FPS + debug tracking — measured as game-frame advance rate (NOT tick rate).
  // Old version incremented per JS tick which always fires at 60Hz, so it
  // reported 60 fps even when the engine was stalling on missing remote
  // inputs (lockstep at high RTT) or pacing/replay overhead held the sim at
  // 24-40 fps. _fpsFrameAtWindowStart captures _frameNum at window open;
  // _fpsCurrent = current _frameNum - _fpsFrameAtWindowStart at window close.
  let _fpsLastTime = 0;
  let _fpsFrameAtWindowStart = -1;
  let _fpsCurrent = 0;
  let _lastRemoteFrame = -1;
  let _lastRemoteFramePerSlot = {}; // slot -> highest frame received from that peer
  let _peerLastAdvanceTime = {}; // slot -> performance.now() when peer last sent a NEW frame
  let _peerPhantom = {}; // slot -> true when peer is detected as unresponsive
  // Lives with C's input ring, not with the transport or active pacing flag.
  const _corePhantomHistory = new Set();
  let _resumeInputGuardUntil = 0;
  let _lifecycleResyncPending = false;
  let _lifecycleResyncStartedAt = 0;
  const EJS_PAUSE_CLEAR_RETRY_DELAYS_MS = [75, 250, 750, 1500];
  const EJS_RESUME_INPUT_GUARD_MS = 300;
  const LIFECYCLE_RESYNC_INPUT_GUARD_MS = 5000;
  const LIFECYCLE_RESYNC_PENDING_TIMEOUT_MS = 15000;
  const _resumeSuppressesLocalInput = (nowInput) => nowInput < _resumeInputGuardUntil || _lifecycleResyncPending;
  const _lateJoinBootstrapSuppressesLocalInput = () =>
    _lateJoinInputBootstrapUntilFrame >= 0 && _frameNum < _lateJoinInputBootstrapUntilFrame;
  const _joinHoldsOwnInputNow = () =>
    _joinHold !== null &&
    window.KNCore.lateJoinInput.joinerHoldsOwnInput(_frameNum, _joinHold.rosterFrame, JOIN_HOLD_LEAD);
  const _releaseLocalFocusInput = () => {
    window.VirtualGamepad?.clearBufferedButtons();
    const hadKeys = _heldKeys.size > 0;
    _heldKeys.clear();

    let hadTouch = false;
    const touchInput = KNState?.touchInput;
    if (touchInput) {
      for (const key in touchInput) {
        if (!Object.prototype.hasOwnProperty.call(touchInput, key)) continue;
        if (touchInput[key]) hadTouch = true;
        touchInput[key] = 0;
      }
    }
    return hadKeys || hadTouch;
  };

  const _markControlsFocusLost = () => {
    if (_controlsFocusLost) return;
    _controlsFocusLost = true;
    setStatus('Click game to refocus controls');
    _config?.onToast?.('Game controls lost focus — click the game');
  };

  const _restoreControlsFocus = (reason = 'pointer') => {
    if (_phase !== PHASE_RUNNING) return;
    try {
      window.focus?.();
    } catch (_) {}
    const target = document.getElementById('game') || document.body;
    if (target) {
      try {
        if (!target.hasAttribute('tabindex')) target.setAttribute('tabindex', '-1');
        target.focus?.({ preventScroll: true });
      } catch (_) {}
    }
    _releaseLocalFocusInput();
    if (_controlsFocusLost) {
      _controlsFocusLost = false;
      setStatus('Connected -- game on!');
      _syncLog(`TAB-FOCUS recovered via ${reason} f=${_frameNum}`);
    }
  };
  const PEER_DEAD_MS = 5000; // 5s without frame advance → peer is dead
  // A gap this long between our own ticks means our loop was frozen (busy
  // machine, debugger, throttled tab), not that a peer went quiet: its
  // inputs couldn't have been processed either. See _creditLocalFreeze.
  const LOCAL_FREEZE_CREDIT_MS = 1000;
  let _lastTickEnterAt = 0;
  // Rollback-mode hard stall threshold. Faster than PEER_DEAD_MS because
  // rollback's frame-advantage ring fills up within ~10 frames (~167ms at
  // 60fps) once inputs stop arriving. Anything past 500ms of silence means
  // cascading prediction-replay work is eating the frame budget, so we
  // freeze the local sim until inputs return. See ROLLBACK-STALL logic.
  const ROLLBACK_STALL_MS = 3000; // was 500 — keep predicting through drops
  let _rollbackStallStart = 0;
  let _inputLateLogTime = {}; // slot -> last time INPUT-LATE was logged (rate-limiting)
  let _rbPendingInputLastLogAt = 0;

  // ── Per-player extra input delay ────────────────────────────────────
  // Each player can hold their own input back EXTRA frames before it is
  // labeled and sent: the input read at frame t goes out as frame t+EXTRA.
  // Every peer still applies a labeled input at label + DELAY_FRAMES, so this
  // player's input lands at t + DELAY_FRAMES + EXTRA on every machine — a
  // per-player delay that stays symmetric (all peers apply it on the same
  // frame) and needs no negotiation, since it only changes this player's own
  // labels. Use: a player on a jittery link takes a little lag so their
  // opponent sees fewer rollbacks, or a player trades feel for smoothness.
  // Changing it mid-match repeats (increase) or skips (decrease) that many
  // of this player's own inputs — on every peer alike, so no desync.
  const EXTRA_INPUT_DELAY_MAX = 8;
  let _extraInputDelay = (() => {
    try {
      const raw = _urlParams.get('extraDelay') ?? localStorage.getItem('kn-extra-input-delay');
      const n = raw === null ? 0 : parseInt(raw, 10);
      return Number.isFinite(n) ? Math.max(0, Math.min(EXTRA_INPUT_DELAY_MAX, n)) : 0;
    } catch (_) {
      return 0;
    }
  })();
  const _extraDelayRaw = new Map(); // frame -> input as read at that frame
  // Called once per newly sampled local frame; returns the input to label
  // with the current frame (the one read EXTRA frames ago).
  const _applyExtraInputDelay = (input) => {
    if (_extraInputDelay <= 0 && _extraDelayRaw.size === 0) return input;
    _extraDelayRaw.set(_frameNum, input);
    for (const f of _extraDelayRaw.keys()) {
      if (f < _frameNum - EXTRA_INPUT_DELAY_MAX - 2) _extraDelayRaw.delete(f);
      else break;
    }
    if (_extraInputDelay <= 0) return input;
    return _extraDelayRaw.get(_frameNum - _extraInputDelay) || KNShared.ZERO_INPUT;
  };

  const _clearInputsForNewMatch = (reason) => {
    _droppedThisMatch = new Set();
    if (_frameNum !== 0) return; // late join keeps its buffers
    _lateJoinBootContinuation = null;
    // Runs before this peer sends lockstep-ready: a peer can start as soon as it sees it, and its first inputs
    // (frame 0+) must survive until startLockstep().
    // Demo synthetic peers inject their inputs once and never resend, so keep theirs.
    const localBuffered = Object.keys(_localInputs || {}).length;
    const preservedRemoteInputs = {};
    const preservedPeerStarted = {};
    let remoteBuffered = 0;
    for (const [, peer] of Object.entries(_peers)) {
      if (peer?.synthetic === true && _isValidPlayerSlot(peer.slot)) {
        if (_remoteInputs[peer.slot]) preservedRemoteInputs[peer.slot] = _remoteInputs[peer.slot];
        if (_peerInputStarted[peer.slot]) preservedPeerStarted[peer.slot] = true;
      }
    }
    for (const [slot, frames] of Object.entries(_remoteInputs || {})) {
      if (!preservedRemoteInputs[slot]) remoteBuffered += Object.keys(frames || {}).length;
    }
    _localInputs = {};
    _remoteInputs = preservedRemoteInputs;
    // A new match starts a new input timeline at frame 0.
    _resetInputMaps();
    _peerInputStarted = preservedPeerStarted;
    _syncLog(`MATCH-INPUT-CLEAR reason=${reason} local=${localBuffered} remote=${remoteBuffered}`);
  };

  const _buildInputHistoryTail = (ack, max, newest = _frameNum - 1) => {
    const tail = [];
    // A resync can rewind into a previously authored range. Repeat only
    // retained inputs strictly before the packet's own frame.
    for (const frame of window.KNCore.framesToSendAgain(ack, newest, max)) {
      const input = _localInputs[frame];
      if (input !== undefined) tail.push({ ...input, frame });
    }
    return tail;
  };

  let _reconnectHistory = null;
  const _reconnectInputTimeline = () => ({ match: KNState.matchId, epoch: _syncQueueEpoch, restore: _resyncCount });
  const _reconnectHistoryIsCurrent = (scope) =>
    scope && scope.match === KNState.matchId && scope.epoch === _syncQueueEpoch && scope.restore === _resyncCount;
  const _recordReconnectInput = () => {
    if (!_reconnectHistoryIsCurrent(_reconnectHistory) || _reconnectHistory.last + 1 !== _frameNum) {
      _reconnectHistory = {
        ..._reconnectInputTimeline(),
        first: _frameNum,
        last: _frameNum,
      };
      return;
    }
    _reconnectHistory.last = _frameNum;
  };

  const _sendReconnectInputHistory = (peer, ch, timeline) => {
    if (_phase !== PHASE_RUNNING || !_useCRollback || _rbTransport !== 'reliable') return;
    if (ch !== peer.dc || ch._knPc !== peer.pc) return;
    if (!_reconnectHistoryIsCurrent(timeline) || !_reconnectHistoryIsCurrent(_reconnectHistory)) return;
    // An ordered channel starts empty after reconnect. The first required
    // input may precede the latest retained frame by the rollback window.
    const frame = _reconnectHistory.last;
    if (frame < 0 || frame > _frameNum || _frameNum - frame > 1) return;
    const input = _localInputs[frame];
    if (input === undefined) return;
    const history = _buildInputHistoryTail(_reconnectHistory.first - 1, RB_INPUT_HISTORY_MAX, frame - 1);
    try {
      const packet = KNShared.encodeInput(frame, input, -1, history);
      ch.send(packet.buffer);
      _syncLog(`reconnect input sent slot=${peer.slot} bytes=${packet.byteLength}`);
    } catch (_) {
      // Reconnect state restoration still runs if the channel closed.
    }
  };

  const _sendFrameInput = (peer, inputDc, localInput, ackFrame, redundantTail, nowSend) => {
    if (inputDc?.readyState !== 'open') return;
    const reliable = inputDc === peer.dc;
    const last = inputDc._knInputSend;
    // Stalled ticks retry each physical channel at its own cadence. A new
    // connection or a changed input at a rewound frame must send immediately.
    if (
      last &&
      last.frame === _frameNum &&
      last.input === localInput &&
      nowSend - last.at < (reliable ? INPUT_RESEND_RELIABLE_MS : INPUT_RESEND_EVERY_MS)
    )
      return;
    try {
      const compactHistory = _rbTransport === 'dual' && (_repeatInputHistoryChannels.has(peer.dc) ? 'repeat' : true);
      inputDc.send(KNShared.encodeInput(_frameNum, localInput, ackFrame, redundantTail, compactHistory).buffer);
    } catch (_) {
      if (reliable && _rbTransport === 'dual') {
        _keepReliableInputs(peer, _frameNum, _frameNum, peer.lastAckFromPeer ?? -1);
      }
      return;
    }
    inputDc._knInputSend = {
      frame: _frameNum,
      input: localInput,
      at: nowSend,
      historyCount: redundantTail?.length ?? 0,
    };
    _confirmAuthoredOwnerInput(_frameNum);
    if (_playerSlot !== 0 && redundantTail) {
      for (const record of redundantTail) _confirmAuthoredOwnerInput(record.frame);
    }
    _rbTransportPacketsSent++;
    if (_catchUpTo >= 0) {
      if (reliable) _catchUpSendsReliable++;
      else _catchUpSendsUnreliable++;
    }
    if (!peer.lastAckAdvanceTime) peer.lastAckAdvanceTime = nowSend;
  };

  const _sendPendingRollbackInitInput = () => {
    const activePeers = getActivePeers();
    if (!activePeers.length) return;

    const hadLocalInputForFrame = Object.prototype.hasOwnProperty.call(_localInputs, _frameNum);
    const suppressEjsPausedInput = !!window.EJS_emulator?.paused;
    const suppressResumeGuardInput = _resumeSuppressesLocalInput(performance.now());
    const localInput = hadLocalInputForFrame
      ? _localInputs[_frameNum]
      : _applyExtraInputDelay(
          _cloneInput(
            _deadbandStick(suppressEjsPausedInput || suppressResumeGuardInput ? KNShared.ZERO_INPUT : readLocalInput()),
          ),
        );
    if (!hadLocalInputForFrame) {
      _localInputs[_frameNum] = localInput;
      _auditRecordLocal(_frameNum, localInput);
      if (!suppressEjsPausedInput && !suppressResumeGuardInput && _extraInputDelay === 0) {
        _rememberAuthoredOwnerInput(_frameNum, localInput, true);
      }
      if (_frameNum === 0 && socket?.id)
        _checkpointBootInput = { match: KNState.matchId, sid: socket.id, value: _ownerTuple(localInput) };
      _checkpoint?.journal.witness(_playerSlot, _frameNum, _ownerTuple(localInput));
    }

    let sent = 0;
    let sendFails = 0;
    const now = performance.now();
    for (const peer of activePeers) {
      try {
        const ackFrame = peer.lastFrameFromPeer ?? -1;
        peer.dc.send(KNShared.encodeInput(_frameNum, localInput, ackFrame, null).buffer);
        _confirmAuthoredOwnerInput(_frameNum);
        _rbTransportPacketsSent++;
        sent++;
        if (!peer.lastAckAdvanceTime) peer.lastAckAdvanceTime = now;
      } catch (_) {
        sendFails++;
      }
    }
    if (now - _rbPendingInputLastLogAt >= 1000) {
      _rbPendingInputLastLogAt = now;
      _syncLog(
        `RB-PENDING-INIT input f=${_frameNum} sent=${sent} sendFails=${sendFails} ` +
          `local=${_formatInputBrief(localInput)}`,
      );
    }
  };

  // ── A guest's start: what it does with the host's delay and start frame ──
  // The host arms its C engine when its match starts and sends each guest the
  // delay and the frame it armed at (`rb-delay:`, `rb-init-frame:`), and both
  // again on every channel to a guest that opens (_sendHostStart). A late
  // joiner learns both from the host's state. Until the guest arms it runs no
  // frame (tick's rb-pending-init hold). KNCore.guestStartStep decides when
  // it arms or stops (web/src/engine-start.ts, specs/engine_start.qnt).
  const _heardHostDelay = () =>
    Number.isInteger(window._rbHostDelay) && window._rbHostDelay >= 0 ? window._rbHostDelay : -1;
  const _heardHostStart = () =>
    Number.isInteger(window._rbHostInitFrame) && window._rbHostInitFrame >= 0 ? window._rbHostInitFrame : -1;
  // A delay as the host sends it: 0 stays 0 (alone in a room the match runs
  // at 0, and a friend who joins runs at it too); anything else is clamped as
  // the host's own was. -1 for what is not a delay.
  const _hostDelayFrom = (value) => {
    const n = parseInt(value, 10);
    if (!Number.isFinite(n) || n < 0) return -1;
    return n === 0 ? 0 : clampRollbackDelay(n);
  };

  // Send the current policy before the start frame can arm a waiting guest.
  const _sendHostStart = (dc) => {
    dc.send(`rb-delay:${DELAY_FRAMES}`);
    _sendInputTransport(dc, _rbTransport);
    dc.send(`rb-init-frame:${_rbInitFrame}`);
  };

  const _guestStart = (source) => {
    if (_playerSlot === 0 || _useCRollback || _coreFatalError || !window._rbPendingInit || !window._rbDoInit) {
      return false;
    }
    const heardDelay = _heardHostDelay();
    const heardStart = _heardHostStart();
    const waitedMs = window._rbPendingInitAt ? performance.now() - window._rbPendingInitAt : 0;
    const step = window.KNCore.guestStartStep(heardDelay, heardStart, _frameNum, waitedMs, RB_INIT_TIMEOUT_MS);
    if (step === 'wait') return false;
    window._rbPendingInit = false;
    window._rbPendingInitAt = 0;
    if (step === 'arm') {
      DELAY_FRAMES = heardDelay;
      if (heardStart < 0) {
        _syncLog(
          `RB-INIT-NO-START-FRAME source=${source} — armed with the host's delay=${heardDelay} at f=${_frameNum}`,
        );
      }
      // A trap while arming leaves the page neither armed nor waiting: it
      // ends the match as any core trap does, never a silent hold.
      try {
        window._rbDoInit(
          heardDelay,
          _frameNum,
          heardStart >= 0 ? `host start frame (${source})` : `own frame at the deadline (${source})`,
        );
      } catch (e) {
        _handleCoreFatal('rollback-init', e);
        return false;
      }
      return true;
    }
    if (step === 'stopFrame') {
      _stopAtStart('start-frame', { source, hostFrame: heardStart, ownFrame: _frameNum });
    } else {
      _stopAtStart('no-host', { source, waitedMs: Math.round(waitedMs) });
    }
    return false;
  };

  const startLockstep = (freshStart = false) => {
    // Late join and reconnect cannot resume a dead core.
    if (_coreFatalError) {
      _syncLog('FATAL-CORE-ABORT start blocked — core is dead, reload required');
      _notifyCoreFatal(_coreFatalMessage);
      return;
    }
    if (_phase === PHASE_RUNNING) return;
    const startHadPendingJoin = _pendingLateJoinPeerSlots.size > 0;
    _phase = PHASE_RUNNING;
    _endHostAnswerDeadline(true);
    _endStartLoadWait(true);
    _endHostStateRetry();
    _clearStartSteps();
    window._knPreventRetroArchVisibilityPause = true;
    _checkStateTransition();

    // Normal starts and late joins meet here. Arm the first flush before
    // checking the core so a failed start can still upload its diagnostics.
    if (!_flushInterval) {
      _cachedMatchId = _cachedMatchId || KNState.matchId;
      _cachedRoom = _cachedRoom || KNState.room;
      _cachedUploadToken = _cachedUploadToken || KNState.uploadToken;
      _socketFlushFails = 0;
      _syncLogAckedSeq = -1;
      _flushInterval = setInterval(_periodicSyncLog, SYNC_LOG_FLUSH_MS);
      // Early flush at 5s so short matches (that freeze, crash, or are
      // aborted before the 30s interval fires) still leave a DB row. This
      // caught a real bug where room 4A2NMSLS was completely invisible
      // after a match froze and the tab was closed before 30s elapsed.
      if (_earlyFlushTimeout) clearTimeout(_earlyFlushTimeout);
      _earlyFlushTimeout = setTimeout(() => {
        _earlyFlushTimeout = null;
        _flushSyncLog();
      }, 5000);
      _startTime = _startTime || performance.now();
    }

    // Detect forked core with C-level deterministic timing exports
    const lsMod = window.EJS_emulator?.gameManager?.Module;
    // Every frame of a match runs on the C engine (specs/engine_start.qnt,
    // everyFrameRunsOnTheCEngine). A core without it cannot play online.
    const missingExports = [
      '_kn_set_deterministic',
      '_kn_set_frame_time',
      '_kn_rollback_init',
      '_kn_pre_tick',
      '_kn_post_tick',
      '_kn_set_frame',
    ].filter((name) => typeof lsMod?.[name] !== 'function');
    if (missingExports.length) {
      _stopAtStart('core', { missing: missingExports });
      return;
    }
    _hasForkedCore = !!(lsMod?._kn_set_deterministic && lsMod._kn_set_frame_time);
    if (_hasForkedCore) {
      _syncLog('forked core detected — C-level deterministic timing');
      if (lsMod?._kn_set_skip_rdp_replay) {
        lsMod._kn_set_skip_rdp_replay(0);
        _rbRdpSkipActive = false;
        _syncLog(`replay RDP skip ${RB_SKIP_RDP_DURING_REPLAY ? 'available' : 'disabled by flag'}`);
      }
      if (lsMod?._kn_set_headless) {
        lsMod._kn_set_headless(0);
        _rbFullHeadlessActive = false;
        _syncLog(`replay full headless ${RB_FULL_HEADLESS_DURING_REPLAY ? 'available by flag' : 'disabled'}`);
      }
      if (lsMod?._kn_set_skip_audio_output) {
        lsMod._kn_set_skip_audio_output(0);
        _rbAudioOutputSkipActive = false;
        _syncLog(`replay audio-output skip ${RB_SKIP_AUDIO_OUTPUT_DURING_REPLAY ? 'available' : 'disabled by flag'}`);
      }
    } else {
      _syncLog('stock core — JS-level timing patch (fallback)');
    }

    // Wire field-granular desync detector. Default mode is C — host-
    // authoritative comparison, digest every 6 frames, no heartbeat — which
    // is cheap in steady state (~3KB/s/peer) and only triggers Claude vision
    // calls when peers actually diverge. Stock CDN cores silently no-op via
    // _hasRequiredExports. Opt out with ?desync=off; ?desync=b promotes to
    // pairwise mode B with the 5s heartbeat (every-frame digests + always-on
    // vision sampling — for active triage only).
    //
    // Where the detector's fields live differs per game, so the page looks
    // its ROM up (KNCore.addressMapFor, web/src/address-maps.ts) and the
    // detector installs that map in the core. A ROM with no map gets no
    // detector: under another game's map the fields would be hashes of
    // unrelated memory with the wrong names on them.
    //
    // For trying a candidate map on a ROM that has none yet (see
    // docs/address-maps.md): ?desync=force runs the detector anyway, with
    // the map of the ROM whose hash is in ?desyncMap=, or SSB64 US's.
    const desyncParam = _diagnosticOptions.desync;
    if (lsMod && window.KNDesync && desyncParam !== 'off') {
      const mapFor = window.KNCore?.addressMapFor;
      const forced = desyncParam === 'force';
      const rom =
        mapFor?.(_config?.romHash) ??
        (forced ? mapFor?.(_urlParams.get('desyncMap') ?? window.KNShared?.SSB64_HASH) : null) ??
        null;
      if (rom) {
        const desyncMode = desyncParam === 'b' ? 'B' : 'C';
        KNDesync.init(lsMod, desyncMode, rom);
      } else {
        _syncLog('KNDesync off: no field address map for this ROM');
      }
    }

    // Only reset frame counter if not a late join (late join sets _frameNum before calling)
    if (_frameNum === 0) {
      // Fresh match (late join sets _frameNum first). Input buffers were already cleared on entering LOCKSTEP_READY;
      // a peer that started first may have sent frames 0+.
      _activeRoster = null;
      _maskSchedule.stop();
      _maskMatchScheduled = true;
      _maskAnnouncedFrame = -1;
      _lastBroadcastRosterFrame = -1;
      _clearLateJoinInputRoster();
      _pendingLateJoinPeerSids.clear();
      _pendingLateJoinPeerSlots.clear();
      // Players left out of this start stay held as late joiners: the late
      // join takes them once the match runs (specs/start_group.qnt).
      for (const slot of _leftOutOfStart) {
        for (const [sid, info] of Object.entries(_knownPlayers)) {
          if (info?.slot === slot) _markPendingLateJoinPeer(sid, slot, 'left out of the start');
        }
      }
      _lateJoinActivatedAtFrame = {};
      _lateJoinInputBootstrapUntilFrame = -1;
      _lateJoinSeededInputFrames = {};
      // On a kn-sync rematch, both peers boot from a bit-identical state
      // captured by the host — the menu-start barrier (which exists to
      // bridge the cold-boot scene-mismatch window) serves no purpose
      // and would suppress input forever if the resumed state is in a
      // gameplay scene (where _isControllableMenuScene returns false).
      _menuStartBarrierReleased = _lockstepStartStateKind === 'kn-sync';
      _menuStartLocalReady = false;
      _menuStartLocalScene = 0;
      _menuStartReleaseAt = 0;
      _menuStartReadyPeers = {};
      _menuStartReadyLastBroadcast = 0;
      // _lastKnownInput is const (object), clear its entries
      for (const k of Object.keys(_lastKnownInput)) delete _lastKnownInput[k];
    }
    _fpsLastTime = performance.now();
    _fpsFrameAtWindowStart = -1;
    _fpsCurrent = 0;
    _lastRemoteFrame = -1;
    _lastRemoteFramePerSlot = {};
    _peerLastAdvanceTime = {};
    _peerPhantom = {};
    _inputLateLogTime = {};
    _resumeInputGuardUntil = 0;
    _stallStart = 0;
    _resetStrictMenuResends();
    _rbInputStallFrame = -1;
    _rbInputStallAt.clear();
    _rbPendingInputLastLogAt = 0;
    window._netplayFrameLog = [];

    // Always frozen time — audio plays via bypass, not OpenAL
    window._kn_inStep = true;
    window._kn_frameTime = 0;
    if (_hasForkedCore) {
      const detMod = window.EJS_emulator?.gameManager?.Module;
      if (detMod?._kn_set_deterministic) {
        detMod._kn_set_deterministic(1);
        _syncLog('C-level deterministic timing enabled (session-wide)');
      }

      // Enable event queue normalization for cross-platform determinism
      if (detMod?._kn_set_normalize_events) {
        detMod._kn_set_normalize_events(1);
        _syncLog('C-level event queue normalization enabled');
      }
      // Interrupt drain disabled — causes silent WASM crashes when
      // handler callbacks fire out of context. Using event queue
      // quantization (KN_EQ_QUANT in normalize) instead.
      // if (detMod?._kn_set_drain_interrupts) {
      //   detMod._kn_set_drain_interrupts(1);
      // }
      // Enable expensive trace streams only when explicitly requested.
      if (_knTraceDiagnostics && detMod?._kn_int_trace_enable) {
        detMod._kn_int_trace_enable(1);
        _syncLog('C-level interrupt trace enabled');
      } else if (detMod?._kn_int_trace_enable) {
        detMod._kn_int_trace_enable(0);
      }

      // Initialize C-level rollback engine if available.
      //
      // CRITICAL: both peers MUST init kn_rollback_init with the SAME delay
      // value, or one peer ends up running rollback (predicting + replaying
      // missing inputs) while the other runs lockstep (waiting for inputs
      // before stepping). That asymmetric protocol cascades into divergence.
      //
      // The host computes a delay (maxDelay), broadcasts `rb-delay:N`, and
      // is the authoritative source. Guests must wait for that broadcast
      // before initializing — initializing first with locally-computed delay
      // and then "updating DELAY_FRAMES" later only fixes the JS-side
      // variable, not the C engine's internal delay.
      const doRollbackInit = (effectiveDelay, initFrameOverride = null, initSource = null) => {
        if (!detMod?._kn_rollback_init) {
          _stopAtStart('core', { missing: ['_kn_rollback_init'] });
          return;
        }
        // Choose init frame: host-broadcast value (when guest is matching the
        // host's init point) or local _frameNum. The SR deferred-init path
        // fires init at the LOCAL MENU→GAMEPLAY transition, which can land on
        // different _frameNum on each peer if pacing-throttle skipped a tick
        // on one side during the menu phase. Initializing rb.frame to the
        // host's frame on guests guarantees both engines label exchanged
        // input-frame numbers against the same simulation point. Late-join
        // already sets _frameNum to the host's frame from the loaded state,
        // so the local fallback is correct there too.
        const initFrame = initFrameOverride != null ? initFrameOverride : _frameNum;
        // Always 4 (KN_MAX_PLAYERS) — avoids contiguous slot assumption.
        const numPlayers = 4;
        // Ring buffer size = rollbackMax + 1 slots × ~8.5MB each (split-rdram).
        // Pre-size for the worst-case ROLLBACK_MAX_DELAY_FRAMES so
        // kn_set_delay_frames can bump delay live without overflowing the
        // ring's apply_frame=current-delay history. Memory: 22 slots ×
        // ~8.5MB ≈ 190MB at the current cap=12.
        const rollbackMax = Math.max(12, ROLLBACK_MAX_DELAY_FRAMES + 10, effectiveDelay + 10);
        if (detMod._kn_set_state_backend) {
          const backendId = RB_ROLLBACK_STATE_BACKEND === 'split-rdram' ? 1 : 0;
          detMod._kn_set_state_backend(backendId);
          _syncLog(`C-ROLLBACK state backend requested=${RB_ROLLBACK_STATE_BACKEND}`);
        } else if (RB_ROLLBACK_STATE_BACKEND === 'split-rdram') {
          _syncLog(
            'C-ROLLBACK split-rdram requested but _kn_set_state_backend export is missing; using retro_serialize',
          );
        }
        // kn_rollback_init starts the C log over. Armed already, this is a
        // re-init within the match (the re-arm at a late join): drain what
        // the engine has logged since the last flush first. Not armed, the
        // buffer holds the last match's tail (its kn_rollback_shutdown line
        // comes after its final flush), which is not this match's to send.
        if (_useCRollback) _drainCDebugLog();
        detMod._kn_rollback_init(rollbackMax, effectiveDelay, _playerSlot, numPlayers);
        _corePhantomHistory.clear();
        for (const record of _lateJoinInputWindows.values()) record.primed = false;
        // The desync detector reports a frame only once it is this far
        // behind the newest one: the engine never replays further back.
        window.KNDesync?.setConfirmWindow?.(rollbackMax);
        if (detMod._kn_get_state_backend) {
          const activeBackend = detMod._kn_get_state_backend() === 1 ? 'split-rdram' : 'retro';
          _syncLog(`C-ROLLBACK state backend active=${activeBackend}`);
        }
        // Push the input-application mode down to the C engine so the replay
        // path mirrors the JS forward-tick split (local at current frame,
        // remote at applyFrame). Mismatched modes between JS and C produce
        // silent state divergence on every replay.
        const localCaps = _localRollbackCaps();
        if (detMod._kn_set_true_rollback) {
          detMod._kn_set_true_rollback(localCaps.trueRollback ? 1 : 0);
          _syncLog(`C-ROLLBACK trueRollback=${localCaps.trueRollback ? 1 : 0}`);
        }
        _configureInputPredictor(detMod, localCaps.trueRollback);
        // Set the C engine's frame counter so kn_get_frame()/exchanged input
        // frame numbers line up across peers. Late-join: _frameNum was set
        // to the host's frame from the loaded state. Deferred-init guest:
        // initFrame is the host's broadcast frame (initFrameOverride).
        if (initFrame > 0) {
          // startLockstep has checked the core has _kn_set_frame.
          detMod._kn_set_frame(initFrame);
          _syncLog(
            `C-ROLLBACK init: set C frame to ${initFrame} (${initSource ?? (initFrameOverride != null ? 'given' : 'local')})`,
          );
        }
        rb_numPlayers = numPlayers;
        _rbRollbackMax = rollbackMax;
        if (!_rbInputPtr && detMod._malloc) _rbInputPtr = detMod._malloc(20);
        _useCRollback = true;
        _rbInitFrame = initFrame;
        _rbConvergedLogged = false;
        // T3: explicit mode marker so the server-side log analyzer knows
        // which netplay mode captured the input audit payload.
        const heapMB = detMod.HEAP8 ? (detMod.HEAP8.byteLength / 1024 / 1024).toFixed(0) : '?';
        _syncLog(
          `C-ROLLBACK init: max=${rollbackMax} delay=${effectiveDelay} slot=${_playerSlot} players=${numPlayers} heapMB=${heapMB}`,
        );

        // A channel may have closed since GO. Send the startup settings now
        // and on every later open (setupDataChannel's onOpen).
        if (_playerSlot === 0) {
          for (const p of Object.values(_peers)) {
            if (p.dc?.readyState === 'open' && p.slot !== null && p.slot !== undefined) {
              try {
                _sendHostStart(p.dc);
              } catch (_) {}
            }
          }
        }
        _syncLog(`audit: recording enabled mode=rollback transport=${_rbTransport}`);
        // P4: reset the failed_rollbacks baseline at init so any increase
        // during the match is detected fresh.
        _rbLastFailedRollbacks = 0;
        // kn_rollback_init started the C log and its dropped count over.
        _cDebugLogLastLen = 0;
        _cDebugLogDropped = 0;
        // Reset divergence diagnostics state
        _rbLastGoodFrame = -1;
        _rbBisectActive = false;
        _rbBisectFramesRemaining = 0;
        _rbBisectCount = 0;
        _rbPendingPostRollbackHash = false;
        // RB-CHECK values of an earlier run: a late join or restart re-inits here.
        _rbCheckClear();
        if (_runSubstate === RUN_RB_STALL) _runSubstate = RUN_NORMAL;
        _rollbackStallStart = 0;

        _configureRollbackMemory(detMod);
        // Input dedup can hide pre-init frames from C; init is its only chance to see them.
        _backfillCInputsFromJs(detMod, 'rollback-init');

        // Allocating the rollback ring can grow the WASM heap. Rebind the
        // runner before its next frame can use a detached memory view.
        recaptureManualRunner(detMod, 'kn-rollback-init');
      };
      window._rbDoInit = doRollbackInit;

      // Common init dispatcher: host inits with the broadcast delay (and
      // broadcasts its init frame from inside doRollbackInit); guest inits
      // only when both rb-delay AND rb-init-frame have been received, so
      // guest's rb.frame matches the host's at init time. If either is
      // missing, arm pending state and let the rb-delay/rb-init-frame
      // handlers fire init when the broadcast arrives.
      const tryInitRollback = () => {
        if (_playerSlot === 0) {
          // Host: init immediately at local frame; doRollbackInit broadcasts
          // rb-init-frame inside so guests can match. A trap here ends the
          // match, as on a guest (_guestStart).
          try {
            doRollbackInit(DELAY_FRAMES);
          } catch (e) {
            _handleCoreFatal('rollback-init', e);
          }
        } else {
          // I1 (MF2): the guest holds from here, and tick() asks
          // KNCore.guestStartStep each frame until it arms or stops.
          window._rbPendingInit = true;
          window._rbPendingInitAt = performance.now();
          if (!_guestStart('try-init') && window._rbPendingInit) {
            const haveDelay = _heardHostDelay() >= 0;
            const haveInitFrame = _heardHostStart() >= 0;
            _syncLog(
              `C-ROLLBACK deferred: waiting for host ` +
                `${haveDelay ? '' : 'rb-delay '}${haveInitFrame ? '' : 'rb-init-frame '}` +
                `broadcast (own delay=${DELAY_FRAMES})`,
            );
          }
        }
      };

      // Every page arms, at a delay of 0 too: alone in a room the match
      // runs at 0, on the C engine like any other.
      tryInitRollback();

      // Override performance.now() during WASM frame steps for COMPLETE timing
      // determinism. Emscripten's _emscripten_get_now calls performance.now()
      // internally, and it's captured in a closure we can't override from outside.
      // By overriding performance.now() itself, we catch ALL timing — clock_gettime,
      // gettimeofday, emscripten_get_now, etc. The override only activates during
      // stepOneFrame() (gated by _inDeterministicStep) so lockstep JS code
      // (stall detection, FPS) still gets real time.
      if (detMod?._kn_get_cycle_time_ms) {
        _deterministicPerfNow = () => {
          if (_inDeterministicStep) {
            const m = window.EJS_emulator?.gameManager?.Module;
            if (m?._kn_get_cycle_time_ms) return m._kn_get_cycle_time_ms();
          }
          return APISandbox.nativePerfNow();
        };
        APISandbox.overridePerfNow(_deterministicPerfNow);
        _syncLog('performance.now() intercepted for deterministic frame steps');
      }
    }

    // Neutralize fast-forward / slow-motion WASM functions.
    // EmulatorJS mobile virtual gamepad has "slow" and "fast" buttons that call
    // _toggle_fastforward / _toggle_slow_motion directly. These set RetroArch
    // runloop flags (RUNLOOP_FLAG_FASTMOTION / RUNLOOP_FLAG_SLOWMOTION) which
    // alter internal frame timing and cause desyncs between players.
    if (lsMod?._toggle_fastforward && !_origToggleFF) {
      _origToggleFF = lsMod._toggle_fastforward;
      _origToggleSM = lsMod._toggle_slow_motion;
      // Force both off in case a player already toggled them before lockstep
      lsMod._toggle_fastforward(0);
      lsMod._toggle_slow_motion(0);
      lsMod._toggle_fastforward = () => {};
      lsMod._toggle_slow_motion = () => {};
      _syncLog('neutralized fast-forward/slow-motion controls');
    }

    // Kill OpenAL's audio system. An active AudioContext + AL_PLAYING source
    // causes desyncs even with frozen _emscripten_get_now. Stop all sources
    // and suspend the AudioContext to eliminate all async audio activity.
    // NOTE: use suspend(), not close() — close() can break the Emscripten
    // OpenAL shim on WKWebView (FxiOS), stalling the WASM core on restart.
    const alMod = window.EJS_emulator?.gameManager?.Module;
    if (alMod?.AL?.contexts) {
      for (const [id, ctx] of Object.entries(alMod.AL.contexts)) {
        if (!ctx) continue;
        // Stop all sources (AL_PLAYING 0x1012 -> AL_STOPPED 0x1014)
        if (ctx.sources) {
          for (const src of Object.values(ctx.sources)) {
            if (src?.state === 0x1012) {
              alMod.AL.setSourceState(src, 0x1014);
            }
          }
        }
        // Suspend the AudioContext and prevent browser from auto-resuming
        // it on user gestures by overriding resume() to be a no-op.
        if (ctx.audioCtx) {
          ctx.audioCtx.suspend();
          ctx.audioCtx.resume = () => Promise.resolve();
        }
        _syncLog(`killed OpenAL audio system (context ${id})`);
      }
    }

    initAudioPlayback();

    // JS-level RNG seed writes happen in every manual-step path. Initialize
    // this as soon as RDRAM is available so menu random selection cannot race
    // a deferred guest rollback init. doRollbackInit still configures the C
    // replay hook when rollback is active.
    {
      const rngMod = window.EJS_emulator?.gameManager?.Module;
      if (rngMod) _initRNGSync(rngMod);
    }

    // Only install diagnostic hooks when explicitly enabled — they add
    // MutationObserver on document.body, touch listeners, and write to
    // window.KNDiag.eventLog which grows unboundedly (17MB+ on mobile in 30 min).
    _diag.init({
      log: _syncLog,
      getFrame: () => _frameNum,
      getSlot: () => _playerSlot,
      isNativePaused: () => _readSceneCurr() === 22 && _readGameStatus() === 2,
      sendScreenshot: (data) => {
        if (!socket?.connected) return;
        socket.emit('game-screenshot', {
          matchId: _cachedMatchId || KNState.matchId,
          ...data,
        });
      },
    });
    if (_isLocalDev && window._KN_DIAG) _diagInstallHooks();

    // DIAG: one-time startup banner for log self-description
    const ua = navigator.userAgent;
    const engine = /Firefox/.test(ua)
      ? 'SpiderMonkey'
      : /Chrome/.test(ua)
        ? 'V8'
        : /Safari/.test(ua)
          ? 'JSC'
          : 'unknown';
    const isMobile = /Mobile|Android|iPhone|iPad/.test(ua);
    _syncLog(
      `DIAG-START slot=${_playerSlot} engine=${engine} mobile=${isMobile} forkedCore=${_hasForkedCore} romHash=${_config?.romHash?.substring(0, 16) || 'none'} coreHash=${window._knCoreHash || 'unknown'} ua=${ua.substring(0, 120)}`,
    );

    const activePeers = getActivePeers();
    const peerSlots = activePeers.map((p) => p.slot);
    _syncLog(`lockstep started -- slot: ${_playerSlot} peerSlots: ${peerSlots.join(',')} delay: ${DELAY_FRAMES}`);
    // From here on frames take their mask from the schedule: the mask this
    // page starts with until the first roster's frame (a late joiner has the
    // host's already).
    if (_maskMatchScheduled && !_maskSchedule.active()) {
      _maskSchedule.start(_controllerPresentMask(), _frameNum);
      _syncLog(`controller masks start: ${_maskSchedule.describe()}`);
    }
    _broadcastRoster();
    _applyControllerPresentMask('start-lockstep');
    _syncLog(`SYNC-MODE: RDRAM hash desync detection, knSync=${_hasKnSync}`);

    // Production netplay needs audible audio on original forward frames.
    // Replay frames suppress RSP audio separately so rollback does not double
    // feed audio or advance HLE-side audio scratch state during catch-up.
    {
      const skipMod = window.EJS_emulator?.gameManager?.Module;
      if (skipMod?._kn_set_skip_rsp_audio) {
        skipMod._kn_set_skip_rsp_audio(0);
        _syncLog('RSP audio mode 0: normal forward audio enabled');
      }
      if (skipMod?._kn_set_skip_audio_output) {
        skipMod._kn_set_skip_audio_output(0);
        _syncLog('Audio output enabled: aiLenChanged feeds deterministic capture buffer');
      }
      const fifo = _captureAudioFifoState(skipMod);
      const samples = skipMod?._kn_get_audio_samples?.();
      const skipOutput = skipMod?._kn_get_skip_audio_output?.();
      const deterministic = skipMod?._kn_get_deterministic?.();
      _syncLog(
        `audio boundary start-lockstep: samples=${samples ?? 'n/a'} ` +
          `fifo=${fifo ? `[${fifo.join(',')}]` : 'n/a'} ` +
          `skipOutput=${skipOutput ?? 'n/a'} deterministic=${deterministic ?? 'n/a'}`,
      );
    }

    installNativeInputGuard();

    setStatus('Connected -- game on!');
    _startTime = performance.now();
    _cachedMatchId = KNState.matchId;
    _cachedRoom = KNState.room;
    _cachedUploadToken = KNState.uploadToken;

    // play.js handles pagehide for both engines; some mobile browsers
    // only signal an app switch with visibilitychange.
    if (!_unloadVisChangeHandler) {
      _unloadVisChangeHandler = () => {
        if (document.visibilityState === 'hidden') void _flushSyncLog({ hidden: true });
      };
      document.addEventListener('visibilitychange', _unloadVisChangeHandler);
    }

    window._lockstepActive = true;

    // C-level sync: detect patched core with kn_sync exports.
    // Detect patched core with kn_sync exports. Buffer is allocated lazily
    // on first use (see ensureSyncBuffer) to avoid triggering WASM memory
    // growth at startup when sync may never be needed.
    const knMod = window.EJS_emulator?.gameManager?.Module;
    _hasKnSync = !!(knMod && knMod._kn_sync_hash && knMod._kn_sync_read && knMod._kn_sync_write);
    if (_hasKnSync) {
      // Sync buffer allocation deferred to first use (ensureSyncBuffer is called
      // inside pushSyncState/applySyncState). Allocating 8MB at init on mobile
      // can trigger WASM memory growth that disrupts DataChannel stability.
      _syncLog(`C-level sync available${_syncBufPtr ? `, buf at ${_syncBufPtr}` : ' (buffer deferred)'}`);
    } else {
      _syncLog('C-level sync NOT available, using getState/loadState fallback');
    }

    let _retroArchUnpauseDisabled = false;

    const _forceRetroArchUnpause = (mod, reason) => {
      if (!mod?._cmd_unpause || _retroArchUnpauseDisabled) return false;
      try {
        mod._cmd_unpause();
        _syncLog(`RetroArch explicit unpause sent on ${reason}`);
        return true;
      } catch (e) {
        const name = e?.name || 'Error';
        const message = e?.message || String(e);
        _syncLog(`RetroArch explicit unpause failed on ${reason}: ${name}: ${message}`);
        if (/memory access out of bounds/i.test(message)) {
          _retroArchUnpauseDisabled = true;
          _syncLog('RetroArch explicit unpause disabled after WASM OOB; relying on foreground/main-loop refresh');
        }
        return false;
      }
    };

    const _clearEjsPauseFlag = (reason) => {
      const emu = window.EJS_emulator;
      const mod = emu?.gameManager?.Module;
      if (emu) emu.paused = false;
      if (!mod?._cmd_unpause && !mod?._toggleMainLoop && !mod?._platform_emscripten_update_window_hidden_cb)
        return !!emu;
      try {
        // RetroArch derives focus from platform_emscripten_is_window_hidden().
        // iOS can miss or delay the internal visibility callback when returning
        // from the app switcher, leaving RetroArch in RUNLOOP_FLAG_PAUSED even
        // though document.hidden is false.
        mod._platform_emscripten_update_window_hidden_cb?.(0);
        mod._toggleMainLoop?.(1);
        _forceRetroArchUnpause(mod, reason);
        // Manual-mode rAF chain can break silently: when EJS_PAUSED is set
        // mid-frame, emscripten_mainloop calls emscripten_pause_main_loop()
        // and returns without scheduling next rAF, so our overrideRAF never
        // re-captures and _pendingRunner stays null. toggleMainLoop(1) only
        // resumes if EJS_MAINLOOP_PAUSED is true at that moment, which can
        // miss this case (e.g., toolbar/popover clicks whose own UI rAF
        // calls used to steal the runner before #62 was filtered; now that
        // isMainLoopRunner keeps those out of _pendingRunner, this is a
        // narrower fallback for EJS pause toggling around the click).
        // Force-recapture so the next stepOneFrame() runs.
        if (_manualMode && !_pendingRunner) {
          recaptureManualRunner(mod, `unpause-no-runner:${reason}`);
        }
        _syncLog(`emulator foreground/pause state refreshed on ${reason}`);
        return true;
      } catch (e) {
        _syncLog(`emulator foreground/pause refresh failed on ${reason}: ${e?.name || 'Error'}: ${e?.message || e}`);
        return false;
      }
    };

    const _clearEjsPauseFlagWithRetries = (reason, { guardInput = true } = {}) => {
      if (guardInput) {
        _resumeInputGuardUntil = Math.max(_resumeInputGuardUntil, performance.now() + EJS_RESUME_INPUT_GUARD_MS);
      }
      _clearEjsPauseFlag(reason);
      for (const delay of EJS_PAUSE_CLEAR_RETRY_DELAYS_MS) {
        setTimeout(() => {
          if (_phase !== PHASE_RUNNING) return;
          if (typeof document !== 'undefined' && document.hidden) return;
          _clearEjsPauseFlag(`${reason}+${delay}ms`);
        }, delay);
      }
    };

    // Background tab handling: do NOT pause the tick loop. Browser naturally
    // throttles setInterval to ~1fps in background tabs, which keeps the
    // player sending input (slowly). Pausing completely breaks multi-tab
    // setups where one tab is always document.hidden.
    //
    // On return, do nothing. The other peer's input stall holds it near our
    // last input whether this tab was throttled or frozen; a freeze thawed
    // within 5s is still in step, though visibilitychange can run before
    // queued packets update our view (#64, #69). Fast-forwarding and wiping
    // inputs leaves holes neither peer can fill, causing mutual input-stall
    // timeouts and phantoming. After 5s the peer may already have phantomed
    // us and run ahead; this path cannot recover that stale state either
    // (#69 item 3 is out of scope).
    let _backgroundAt = 0;
    const _noteLifecycleReturn = (reason) => {
      // Waiting to arm: the page has run no frame, and its frame must stay
      // the host's start (specs/engine_start.qnt, tabReturnWhileWaitingTest).
      if (window._rbPendingInit) {
        _syncLog(`${reason}: waiting to arm — no fast-forward/resync (f=${_frameNum})`);
        return;
      }
      _syncLog(`${reason}: rollback mode — no fast-forward/resync (behind=${_lastRemoteFrame - _frameNum})`);
    };

    _visChangeHandler = () => {
      _recoveryVisibilityChangedAt = performance.now();
      if (_phase !== PHASE_RUNNING) return;
      if (document.hidden) _finishQualityWindow();
      else _startQualityWindow();
      if (document.hidden) {
        _trainingCapture?.pause();
        _backgroundAt = Date.now();
        _releaseLocalFocusInput();
        _clearEjsPauseFlag('tab hidden');
        _syncLog(`tab hidden at frame ${_frameNum}`);
        // BF2: warn user if tab goes hidden during boot convergence
        const inBoot = (_rbInitFrame >= 0 && _frameNum - _rbInitFrame <= BOOT_GRACE_FRAMES) || !_inGameplay;
        if (inBoot) {
          window.knShowToast?.('Game is backgrounded \u2014 switch to this tab to continue', 'warn');
        }
      } else {
        const bgDuration = _backgroundAt ? Date.now() - _backgroundAt : 0;
        _backgroundAt = 0;
        // M4: reset MF6 watchdog clock on tab return so background time doesn't
        // trigger a false-positive TICK-STUCK alert on the first foreground tick.
        _tickStuckLastAdvanceAt = performance.now();
        _tickStuckWarnFired = false;
        _tickStuckErrorFired = false;
        _releaseLocalFocusInput();
        _clearEjsPauseFlagWithRetries('tab visible');
        _syncLog(`tab visible (was background ${bgDuration} ms)`);

        // BF6: resume AudioContext on visibility return — browsers suspend
        // AudioContext when tab is hidden, and it won't auto-resume.
        if (_audio?.ctx?.state && _audio.ctx.state !== 'running') {
          _audio.ensureRunning?.('visibility-return');
          _syncLog(`audio context resume requested on tab return (state=${_audio.ctx.state})`);
        }
        // Also resume EJS AudioContext if accessible
        const ejsAudioCtx = window.EJS_emulator?.audioContext;
        if (ejsAudioCtx?.state === 'suspended') {
          ejsAudioCtx.resume().catch(() => {});
        }

        // Short background (<500ms): no action needed (audio resume above still fires)
        if (bgDuration < 500) return;

        // Notify peers we returned (toast only, no gameplay effect)
        const activePeers2 = getActivePeers();
        for (const p of activePeers2) {
          try {
            p.dc.send('peer-resumed');
          } catch (_) {}
        }

        _noteLifecycleReturn('bg-return');
      }
    };
    document.addEventListener('visibilitychange', _visChangeHandler);

    // Focus/blur tracking: document.hasFocus() gates gamepad reads, so
    // losing focus silently zeroes input. Log transitions so session logs
    // show exactly when input capture stopped/resumed.
    _focusHandler = () => {
      if (_phase === PHASE_RUNNING) {
        _restoreControlsFocus('focus');
        _clearEjsPauseFlagWithRetries('focus');
        _syncLog(`TAB-FOCUS gained f=${_frameNum}`);
      }
    };
    _blurHandler = () => {
      if (_phase === PHASE_RUNNING) {
        _releaseLocalFocusInput();
        _markControlsFocusLost();
        _syncLog(`TAB-FOCUS lost f=${_frameNum}`);
      }
    };
    window.addEventListener('focus', _focusHandler);
    window.addEventListener('blur', _blurHandler);

    _focusRestoreHandler = (event) => {
      if (_phase !== PHASE_RUNNING) return;
      const target = event?.target;
      if (target?.closest?.('#toast-container')) return;
      const control = target?.closest?.('#virtual-gamepad, #contextual-reset button, #reset-combo-hold');
      if (control) {
        const reason = control.id === 'virtual-gamepad' ? 'virtual-gamepad' : 'reset-combo';
        const hadControlsFocusLost = _controlsFocusLost;
        if (hadControlsFocusLost) {
          _controlsFocusLost = false;
          setStatus('Connected -- game on!');
          _syncLog(`TAB-FOCUS recovered via ${reason} f=${_frameNum}`);
        }
        if (hadControlsFocusLost || window.EJS_emulator?.paused) {
          _clearEjsPauseFlagWithRetries(event?.type || reason, { guardInput: false });
        }
        return;
      }
      if (!_controlsFocusLost && !window.EJS_emulator?.paused) return;
      _restoreControlsFocus(event?.type || 'pointer');
      _clearEjsPauseFlagWithRetries(event?.type || 'pointer');
    };
    document.addEventListener('pointerdown', _focusRestoreHandler, true);
    document.addEventListener('touchstart', _focusRestoreHandler, true);

    _pageHideHandler = (event) => {
      if (_phase !== PHASE_RUNNING) return;
      _backgroundAt = Date.now();
      _releaseLocalFocusInput();
      _clearEjsPauseFlag('pagehide');
      _syncLog(`pagehide at frame ${_frameNum} persisted=${!!event?.persisted}`);
    };
    _pageShowHandler = (event) => {
      if (_phase !== PHASE_RUNNING) return;
      const bgDuration = _backgroundAt ? Date.now() - _backgroundAt : 0;
      _backgroundAt = 0;
      _tickStuckLastAdvanceAt = performance.now();
      _tickStuckWarnFired = false;
      _tickStuckErrorFired = false;
      _releaseLocalFocusInput();
      _clearEjsPauseFlagWithRetries('pageshow');
      _syncLog(`pageshow at frame ${_frameNum} persisted=${!!event?.persisted} backgroundMs=${bgDuration}`);
      if (bgDuration >= 500) {
        _noteLifecycleReturn('pageshow');
      }
    };
    window.addEventListener('pagehide', _pageHideHandler);
    window.addEventListener('pageshow', _pageShowHandler);

    // Network change detection: mobile WiFi↔cellular switches cause desync.
    // Request a FULL (non-delta) resync when the network path changes.
    _networkChangeHandler = () => {
      if (_phase !== PHASE_RUNNING) return;
      _syncLog('network change detected — requesting full resync');
      if (_playerSlot !== 0) {
        _setLastSyncState(null, 'network-change');
        _lastResyncTime = 0; // clear cooldown
        _resyncRequestInFlight = false; // override — network change resync always wins
        _clearSyncTarget();
        const hostPeer = Object.values(_peers).find((p) => p.slot === 0);
        if (hostPeer?.dc?.readyState === 'open') {
          try {
            _sendResyncRequest(hostPeer.dc, _beginResyncRequest(), 'sync-request-full');
          } catch (_) {
            _resyncRequestInFlight = false;
          }
        }
      } else {
        // Host: reset sync interval so hash checks resume quickly
        _consecutiveResyncs = 0;
        _syncCheckInterval = _syncBaseInterval;
      }
    };
    const conn = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
    if (conn) conn.addEventListener('change', _networkChangeHandler);
    window.addEventListener('online', _networkChangeHandler);

    // The guest starts after receiving the host's configuration. Shift the
    // host's first slot when the existing input window can cover that trip.
    let startHoldMs = 0;
    if (
      freshStart &&
      _playerSlot === 0 &&
      _frameNum === 0 &&
      activePeers.length === 1 &&
      _leftOutOfStart.size === 0 &&
      window.KNCore.canAlignHostStart?.(_startCohortSlots, startHadPendingJoin, activePeers[0].slot) &&
      !_demoMode &&
      _useCRollback &&
      activePeers[0].synthetic !== true &&
      !_delayIsLockstep() &&
      _rbTransport === 'dual'
    ) {
      const samples = activePeers[0].rttSamples;
      const rtt = samples?.length === 20 ? samples[10] : 0;
      startHoldMs = window.KNCore.hostStartHoldMs?.(rtt, TICK_TARGET_MS, DELAY_FRAMES) ?? 0;
      _syncLog(`RB-START-HOLD ms=${startHoldMs.toFixed(2)} rtt=${rtt.toFixed(2)}`);
    }

    // Display callbacks give a throttled timer another opportunity to run a
    // due frame. Both callbacks share the deadline and forward-frame spacing.
    if (_coreFatalError) return; // abort during startLockstep setup must not leave a pump running
    const tickDue = window.KNCore.rollbackTickDue;
    const tickEligibleAt = window.KNCore.rollbackTickEligibleAt;
    _tickNextAt = performance.now() + TICK_TARGET_MS + startHoldMs;
    let lastForwardAt = -Infinity;
    let tickWorkerFailed = false;
    const pump = (source) => {
      if (_phase !== PHASE_RUNNING || _externalTickPaused) return;
      const now = performance.now();
      const dueAt = _tickNextAt;
      if (!tickDue(now, dueAt, lastForwardAt)) return;

      if (tickEligibleAt) _executionTiming?.slotEnter?.(dueAt, tickEligibleAt(dueAt, lastForwardAt), now, source);
      const missedSlot = tickDue(now, dueAt + TICK_TARGET_MS, lastForwardAt);
      let frameBeforeTick = _frameNum;
      tick();
      // Replay re-simulates old frames and leaves this slot unspent. Keep
      // working on it within the replay budget, then yield to the browser.
      while (
        _tickReplayOnly &&
        _phase === PHASE_RUNNING &&
        !_externalTickPaused &&
        performance.now() - now < TICK_REPLAY_PUMP_BUDGET_MS
      ) {
        frameBeforeTick = _frameNum;
        tick();
      }
      if (_tickReplayOnly || _phase !== PHASE_RUNNING) {
        _executionTiming?.slotYield?.(performance.now());
        return;
      }
      const after = performance.now();
      if (_frameNum > frameBeforeTick) lastForwardAt = after;

      _tickNextAt += TICK_TARGET_MS;
      // A long interruption can leave more debt than a normal replay.
      let skippedSlots = 0;
      if (after - _tickNextAt > TICK_TARGET_MS * TICK_MAX_BACKLOG_SLOTS) {
        skippedSlots = Math.floor((after - _tickNextAt) / TICK_TARGET_MS);
        _tickDroppedSlots += skippedSlots;
        _tickNextAt = after + TICK_TARGET_MS;
        _syncLog(
          `TICK-SCHEDULER-GAP f=${_frameNum} lateWakeMs=${Math.round(Math.max(0, now - dueAt))} ` +
            `tickWorkMs=${Math.round(after - now)} skippedSlots=${skippedSlots} hidden=${document.hidden}`,
        );
      }
      _executionTiming?.slotConsume?.(after, _tickNextAt, skippedSlots);
      // Low Power Mode can align both document timers and display callbacks.
      if (missedSlot && !document.hidden && !_tickWorker && !tickWorkerFailed) startTickWorker();
    };
    const startTickWorker = () => {
      try {
        const worker = new Worker('/static/rollback-tick-worker.js', { name: 'kn-rollback-clock' });
        _tickWorker = worker;
        const requestWake = () => worker.postMessage(Math.max(TICK_PUMP_INTERVAL_MS, _tickNextAt - performance.now()));
        worker.onmessage = () => {
          if (_tickWorker !== worker) return;
          if (document.hidden || _externalTickPaused) {
            worker.terminate();
            _tickWorker = null;
            return;
          }
          pump('worker');
          if (_tickWorker === worker) requestWake();
        };
        worker.onerror = () => {
          if (_tickWorker !== worker) return;
          worker.terminate();
          _tickWorker = null;
          tickWorkerFailed = true;
          _syncLog('tick scheduler worker unavailable');
        };
        _syncLog('tick scheduler worker started');
        requestWake();
      } catch {
        tickWorkerFailed = true;
        _syncLog('tick scheduler worker unavailable');
      }
    };
    const pumpOnDisplay = () => {
      _tickRaf = null;
      if (!document.hidden) pump('display');
      if (_tickInterval !== null) _tickRaf = APISandbox.nativeRAF(pumpOnDisplay);
    };
    _tickInterval = setInterval(() => pump('timer'), TICK_PUMP_INTERVAL_MS);
    _tickRaf = APISandbox.nativeRAF(pumpOnDisplay);
    _syncLog(`tick scheduler target=${TICK_TARGET_MS.toFixed(2)}ms pump=${TICK_PUMP_INTERVAL_MS}ms + display`);
    _startQualityWindow();
    _resetCanvasCadence();

    // Live RTT probe — runs every 5s to catch latency spikes (e.g. 5G jitter).
    // Delay is fixed for the session — no live RTT probes.
  };

  const stopSync = () => {
    _finishQualityWindow();
    window.VirtualGamepad?.clearBufferedButtons();
    _phase = PHASE_STOPPED;
    _cancelEscalationClock();
    _cancelResyncDeadline();
    _clearSyncTarget();
    _cancelScheduledSyncClock();
    _tickStuckLastFrame = -1;
    _tickStuckLastAdvanceAt = 0;
    _tickStuckWarnFired = false;
    _tickStuckErrorFired = false;
    _endCatchUp(window.EJS_emulator?.gameManager?.Module ?? {}, 'the match stopped');
    _lateJoinPausedAt = null;
    _clearLateJoinGuestPause();
    _runSubstate = RUN_NORMAL;
    _checkStateTransition();
    window._lockstepActive = false;
    _resyncRequestInFlight = false;
    _reconnectAnswerDebt = null;
    _cancelReconnectAnswerClock();
    _hostReconnectDebts.clear();
    _cancelHostReconnectClock();
    _hostAuthoredReceipts.clear();
    _deferredPhantomRecovery.clear();
    _reconnectProofPeers.clear();
    _unsafeCheckpointRoutes.clear();
    _checkpointCaps.clear();
    _checkpointBootInput = null;
    _checkpoint?.close();
    _checkpoint = null;
    _checkpointRoute = null;
    _checkpointFloor = 0;
    ++_hostReconnectFenceVersion;
    _resyncRequestAt = -1;
    _owedResync = false;
    _owedResyncAsksAgain = 0;
    _hostNumbersAnswers = false;
    _syncAnswerFor = 0;
    // A late join's owed resync belongs to this match: it does not carry
    // into the next one on this page.
    _lateJoinLostHost = false;
    _lateJoinLostHostAsks = 0;
    _lastAppliedSyncHostFrame = -1;
    _lastAppliedRecoveryId = 0;
    _resetStrictMenuResends();

    // Re-enable RSP audio DRAM writes
    const stopMod = window.EJS_emulator?.gameManager?.Module;
    // Pause before restoring native rAF. In manual mode, Emscripten still
    // thinks its main loop is resumed, but its runner is captured by the rAF
    // interceptor. Restoring native rAF while resumed can leave a stale runner
    // plus the next streaming resume loop alive at once.
    if (_manualMode && stopMod?.pauseMainLoop) {
      try {
        stopMod.pauseMainLoop();
        _syncLog('paused EJS main loop before restoring native rAF');
      } catch (e) {
        _syncLog(`pause before rAF restore failed: ${e?.message || e}`);
      }
    }
    if (stopMod?._kn_set_headless) {
      stopMod._kn_set_headless(0);
      _rbFullHeadlessActive = false;
    }
    if (stopMod?._kn_set_skip_rdp_replay) {
      stopMod._kn_set_skip_rdp_replay(0);
      _rbRdpSkipActive = false;
    }
    if (stopMod?._kn_set_skip_audio_output) {
      stopMod._kn_set_skip_audio_output(0);
      _rbAudioOutputSkipActive = false;
    }
    if (stopMod?._kn_set_skip_rsp_audio) stopMod._kn_set_skip_rsp_audio(0);
    _resetControllerPresentMask();
    _destroyRollbackVisualFreeze();

    // Shutdown C-level rollback
    if (_useCRollback) {
      if (stopMod?._kn_rollback_shutdown) stopMod._kn_rollback_shutdown();
      if (_rbInputPtr && stopMod?._free) {
        stopMod._free(_rbInputPtr);
        _rbInputPtr = 0;
      }
      if (_rbRegionsBufPtr && stopMod?._free) {
        stopMod._free(_rbRegionsBufPtr);
        _rbRegionsBufPtr = 0;
      }
      _useCRollback = false;
      _inGameplay = false;
    }
    // Free auxiliary WASM scratch buffers regardless of _useCRollback —
    // they may have been allocated lazily during prior rollback ticks.
    // Without this, EmulatorJS destroy/recreate leaves stale offsets
    // pointing into a freshly initialized WASM heap.
    if (stopMod?._free) {
      if (_rbFatalBuf) {
        stopMod._free(_rbFatalBuf);
        _rbFatalBuf = 0;
      }
      if (_rbHashBufPtr) {
        stopMod._free(_rbHashBufPtr);
        _rbHashBufPtr = 0;
      }
      if (_rbTaintBufPtr) {
        stopMod._free(_rbTaintBufPtr);
        _rbTaintBufPtr = 0;
      }
      if (window._rbMispredBuf) {
        stopMod._free(window._rbMispredBuf);
        window._rbMispredBuf = 0;
      }
      if (_mispredBufPtr && _mispredBufMod === stopMod) stopMod._free(_mispredBufPtr);
      _mispredBufPtr = 0;
      _mispredBufMod = null;
    } else {
      // No WASM module available (already destroyed) — drop the JS-side
      // offsets so we don't reuse them against a future fresh heap.
      _rbFatalBuf = 0;
      _rbHashBufPtr = 0;
      _rbTaintBufPtr = 0;
      window._rbMispredBuf = 0;
      _mispredBufPtr = 0;
      _mispredBufMod = null;
    }
    // Clear host-broadcast init params so a back-to-back match doesn't fire
    // its tryInitRollback with stale values from the previous match's host
    // before the new rb-delay/rb-init-frame broadcasts arrive.
    window._rbHostDelay = undefined;
    window._rbHostInitFrame = undefined;
    window._rbPendingInit = false;
    window._rbPendingInitAt = 0;

    // Disable all deterministic timing
    window._kn_inStep = false;
    window._kn_frameTime = 0;
    window._kn_useRelativeCycles = false;
    if (_hasForkedCore) {
      const mod = window.EJS_emulator?.gameManager?.Module;
      if (mod?._kn_set_deterministic) mod._kn_set_deterministic(0);
      if (mod?._kn_set_normalize_events) mod._kn_set_normalize_events(0);
      if (mod?._kn_set_drain_interrupts) mod._kn_set_drain_interrupts(0);
    }
    // Undo the boot-audio-stall stand-in clock (if any) on every core AL
    // context — this tab's emulator can be hibernated and woken for a later
    // streaming game (play.js wakeEmulator), and by then a left-behind
    // stand-in would be minutes ahead of real time, scheduling every buffer
    // in the future and silencing audio (including the guest stream).
    for (const ctx of coreAlAudioCtxs()) removeStandInAudioClock(ctx);
    // Restore speed-control functions
    if (_origToggleFF) {
      const mod2 = window.EJS_emulator?.gameManager?.Module;
      if (mod2) {
        mod2._toggle_fastforward = _origToggleFF;
        mod2._toggle_slow_motion = _origToggleSM;
      }
      _origToggleFF = null;
      _origToggleSM = null;
    }
    // Restore performance.now — the override closure retains references to the
    // WASM Module, preventing GC of tens of MB after destroyEmulator().
    if (_deterministicPerfNow) {
      performance.now = Performance.prototype.now.bind(performance);
      _deterministicPerfNow = null;
    }
    // Remove visibilitychange handler to prevent duplicates on game restart
    if (_visChangeHandler) {
      document.removeEventListener('visibilitychange', _visChangeHandler);
      _visChangeHandler = null;
    }
    // Remove network change handlers
    if (_networkChangeHandler) {
      const conn = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
      if (conn) conn.removeEventListener('change', _networkChangeHandler);
      window.removeEventListener('online', _networkChangeHandler);
      _networkChangeHandler = null;
    }
    if (_focusHandler) {
      window.removeEventListener('focus', _focusHandler);
      _focusHandler = null;
    }
    if (_blurHandler) {
      window.removeEventListener('blur', _blurHandler);
      _blurHandler = null;
    }
    if (_focusRestoreHandler) {
      document.removeEventListener('pointerdown', _focusRestoreHandler, true);
      document.removeEventListener('touchstart', _focusRestoreHandler, true);
      _focusRestoreHandler = null;
    }
    _controlsFocusLost = false;
    if (_pageHideHandler) {
      window.removeEventListener('pagehide', _pageHideHandler);
      _pageHideHandler = null;
    }
    if (_pageShowHandler) {
      window.removeEventListener('pageshow', _pageShowHandler);
      _pageShowHandler = null;
    }
    _stopTickPump();
    _tickNextAt = 0;
    if (window._knTickDeltas) window._knTickDeltas.length = 0;
    window._knLastTickWall = 0;
    // Restore rAF if we intercepted it (other overrides restored in stop())
    if (_manualMode) {
      _manualSchedulerModule?.knSetManualScheduler(null);
      _manualSchedulerModule = null;
      APISandbox.restoreAll();
      // Restore EJS / gameManager / WASM pause overrides installed in
      // enterManualMode. Match the install order so any chained restore
      // unwinds cleanly even if some refs were never patched.
      const ejs = window.EJS_emulator;
      const gm = ejs?.gameManager;
      const mod = gm?.Module;
      if (gm?._knOriginalToggleMainLoop) {
        gm.toggleMainLoop = gm._knOriginalToggleMainLoop;
        delete gm._knOriginalToggleMainLoop;
      }
      if (ejs?._knOriginalPause) {
        ejs.pause = ejs._knOriginalPause;
        ejs.togglePlaying = ejs._knOriginalTogglePlaying;
        delete ejs._knOriginalPause;
        delete ejs._knOriginalTogglePlaying;
      }
      if (mod?._knOriginalCmdPause) {
        mod._cmd_pause = mod._knOriginalCmdPause;
        delete mod._knOriginalCmdPause;
      }
      if (mod?._knOriginalCmdTogglePause) {
        mod._cmd_toggle_pause = mod._knOriginalCmdTogglePause;
        delete mod._knOriginalCmdTogglePause;
      }
    }
    _manualMode = false;
    _pendingRunner = null;
    _setLastSyncState(null, 'stopSync');
    _pendingLateJoinPeerSids.clear();
    _pendingLateJoinPeerSlots.clear();
    _startCohortSlots = null;
    _lateJoinActivatedAtFrame = {};
    _lateJoinInputBootstrapUntilFrame = -1;
    _lateJoinSeededInputFrames = {};
    _joinHold = null;
    _lateJoinOriginalWait = null;
    _lateJoinBootContinuation = null;
    // Free C-level sync buffers
    if (_syncBufPtr && _hasKnSync) {
      const modStop = window.EJS_emulator?.gameManager?.Module;
      if (modStop === _syncBufferOwner && modStop?._free) {
        modStop._free(_syncBufPtr);
      }
      _syncBufPtr = 0;
      _syncBufferOwner = null;
    }
    _hasKnSync = false;
    _frameAdvantage = 0;
    _frameAdvRaw = 0;
    if (_runSubstate === RUN_PACING) _runSubstate = RUN_NORMAL;
    _pacingThrottleStartAt = 0;
    _pacingCapsCount = 0;
    _pacingCapsFrames = 0;
    _pacingMaxAdv = 0;
    _pacingAdvSum = 0;
    _pacingAdvCount = 0;
    _pacingLastLogAt = 0;
    _pacingSuppressedLogs = 0;
    _lastPacingStateLogAt = 0;
    _rbPendingInputLastLogAt = 0;
    // Remove diagnostic hooks (delegated to kn-diagnostics.js)
    _diag?.cleanup();
  };

  // Diagnostic: per-tick early-return tracker. Each rAF the tick logs
  // its outcome ("advance", "skip:phase", "skip:rb-stall", etc.) into
  // a counter map plus a recent-history ring. Toggled via
  // ?tickReturnTrace=1 / localStorage 'kn-tick-return-trace'. Costs
  // negligible when off (counter increment + truncate ring).
  const _tickReturnCounts = Object.create(null);
  const _tickReturnRing = []; // [{ t, frame, tag }]
  const _TICK_RETURN_RING_MAX = 240;
  const _tickReturnTraceEnabled = _diagnosticOptions.tickReturnTrace;
  const _executionTiming = _isLocalDev && RB_TICK_PROFILE ? window.__knBenchmarkExecution : null;
  const _markTickReturn = (tag) => {
    _executionTiming?.finish(tag);
    _tickReturnCounts[tag] = (_tickReturnCounts[tag] || 0) + 1;
    if (_tickReturnTraceEnabled) {
      _tickReturnRing.push({ t: performance.now(), frame: _frameNum, tag });
      if (_tickReturnRing.length > _TICK_RETURN_RING_MAX) _tickReturnRing.shift();
    }
  };
  let _tickEnteredCount = 0;
  // Last checkpoint reached inside tick() — overwrites each call. When the
  // run freezes and no _markTickReturn fires for thousands of ticks, the
  // last value here pinpoints which control-flow region tick() last
  // executed before exiting via an unmarked path or exception.
  let _tickLastCheckpoint = 'init';
  // Counts how many times each checkpoint is reached (cumulative). At
  // freeze, the checkpoint with the highest count among "reached but no
  // following marker fires" is the bottleneck region.
  const _tickCheckpointCounts = Object.create(null);
  const _chk = (name) => {
    _tickLastCheckpoint = name;
    _tickCheckpointCounts[name] = (_tickCheckpointCounts[name] || 0) + 1;
  };
  if (_isLocalDev) {
    window.knTickReturnStats = () => ({
      counts: { ..._tickReturnCounts },
      recent: _tickReturnRing.slice(-60),
      tickEntered: _tickEnteredCount,
      lastCheckpoint: _tickLastCheckpoint,
      checkpointCounts: { ..._tickCheckpointCounts },
    });
  }

  // I1: a sync state waits for an in-flight replay at most this long; then
  // an installed state can supersede it.
  const SYNC_APPLY_REPLAY_WAIT_MS = 1000;
  let _syncApplyDeferredAt = 0;
  const _syncReplayActive = () => {
    const mod = window.EJS_emulator?.gameManager?.Module;
    return mod?._kn_get_replay_depth?.() > 0 || (mod?._kn_peek_pending_rollback?.() ?? -1) >= 0;
  };
  const _syncApplyReplayStep = () => {
    // A catch-up ends within MAX_CATCH_UP_FRAMES ticks (_startCatchUp): the
    // newer state is applied then, from the frame the guest is back on.
    if (_catchUpTo >= 0) return 'wait';
    if (!_syncReplayActive()) {
      _syncApplyDeferredAt = 0;
      return 'apply';
    }
    const now = performance.now();
    if (!_syncApplyDeferredAt) {
      _syncApplyDeferredAt = now;
      _syncLog(`SYNC-APPLY-DEFERRED f=${_frameNum} — rollback replay in flight`);
    }
    if (now - _syncApplyDeferredAt < SYNC_APPLY_REPLAY_WAIT_MS) return 'wait';
    _syncLog(`SYNC-APPLY-DEFERRED timeout f=${_frameNum} — attempting state install`);
    _syncApplyDeferredAt = 0;
    return 'replace';
  };

  let _stopGuestRecoveryClock = null;
  const _cancelGuestRecoveryClock = () => {
    const stop = _stopGuestRecoveryClock;
    _stopGuestRecoveryClock = null;
    _syncApplyDeferredAt = 0;
    stop?.();
  };
  const _guestRecoveryAtBoundary = () => _syncTargetFrame <= 0 || _frameNum >= _syncTargetFrame;
  const _guestRecoveryBlocked = () =>
    _checkpoint?.busy ||
    (_config?.matchReturn && !_config.matchReturn.playing) ||
    _lateJoinHoldsFrame() ||
    window._rbPendingInit ||
    (_playerSlot !== 0 && !_isSpectator && _lastUsersUpdated?.hostReturnDeadline && !hostGameConnected());
  const _guestRecoveryHoldsFrame = () => {
    if (_catchUpTo >= 0 || !_guestRecoveryAtBoundary() || _guestRecoveryBlocked()) return false;
    const replaying = _syncReplayActive();
    // Pending replay must be allowed to run. Once it is settled (or its
    // existing grace expires), pause normal steps for the recovery wake.
    return (
      !replaying || (_syncApplyDeferredAt > 0 && performance.now() - _syncApplyDeferredAt >= SYNC_APPLY_REPLAY_WAIT_MS)
    );
  };
  const _armGuestRecoveryClock = () => {
    if (_stopGuestRecoveryClock) return;
    const epoch = _syncQueueEpoch;
    const stop = window.KNCore.startEvery(() => {
      if (_stopGuestRecoveryClock !== stop) return;
      if (epoch !== _syncQueueEpoch || _phase === PHASE_STOPPED || _coreFatalError || !_pendingResyncState) {
        _cancelGuestRecoveryClock();
        return;
      }
      if (_phase !== PHASE_RUNNING || _guestRecoveryBlocked()) return;
      try {
        _serviceGuestRecoveryBoundary();
      } catch (error) {
        _handleCoreFatal('guest-resync-boundary', error);
      }
      if (!_pendingResyncState || _coreFatalError) _cancelGuestRecoveryClock();
    }, 16);
    _stopGuestRecoveryClock = stop;
  };
  const _stageGuestRecovery = (state) => {
    if (!_pendingResyncState) _syncApplyDeferredAt = 0;
    _pendingResyncState = state;
    _armGuestRecoveryClock();
  };
  const _serviceGuestRecoveryBoundary = () => {
    // Async resync: apply buffered state at clean frame boundary.
    // Coordinated injection: hold state until _syncTargetFrame so host and guest
    // both reach that frame before the state is applied — snap = 0.
    //
    // A state can't be loaded while a rollback replay is in flight: C refuses
    // kn_set_frame then, so JS would rewind its frame counter while C kept
    // its own and finished the old replay over the new state (the peers
    // split from that frame). Hold the state until the replay finishes.
    // The answer to a request given up on, from before this guest's frame or
    // the frame the newest request named: applied, it would take this guest
    // back (specs/resync_flow.qnt, aLateAnswerDoesNotTakeTheGuestBack).
    // The same freshness check applies before and after the target's
    // deadline. Dropping an older answer leaves the current target armed.
    if (_isLateAnswerBehind(_pendingResyncState)) {
      _syncLog(
        `SYNC-LATE-ANSWER-DROPPED f=${_frameNum} answerFor=${_pendingResyncState.answerFor} ` +
          `newest=${_resyncRequestId} frame=${_pendingResyncState.frame} asked=${_resyncRequestAt} ` +
          `target=${_syncTargetFrame}`,
      );
      _pendingResyncState = null;
    }
    // A state further back than this guest catches up from (KNCore.catchUp.catchUpStep,
    // proved; specs/resync_flow.qnt, tooOldToCatchUpTest): not applied, as a
    // late answer is not. The request it answered has ended, so an owed
    // resync is asked for again here, or given up visibly.
    if (
      _pendingResyncState &&
      _canCatchUp() &&
      window.KNCore.catchUp.catchUpStep(_pendingResyncState.frame, _frameNum, MAX_CATCH_UP_FRAMES) === 'refuse'
    ) {
      _syncLog(
        `SYNC-TOO-OLD-DROPPED f=${_frameNum} frame=${_pendingResyncState.frame} ` +
          `behind=${_frameNum - _pendingResyncState.frame} max=${MAX_CATCH_UP_FRAMES} ` +
          `answerFor=${_pendingResyncState.answerFor ?? 0} newest=${_resyncRequestId}`,
      );
      _pendingResyncState = null;
      const then = window.KNCore.catchUp.tooOldStep(
        _owedResync,
        _resyncRequestInFlight,
        _owedResyncAsksAgain,
        RESYNC_MAX_ASKS_AGAIN,
      );
      if (then === 'askAgain') _askAgainForOwedResync();
      else if (then === 'stopAsking') _stopAskingForOwedResync('its answers came too late to catch up from');
    }
    const pending = _pendingResyncState;
    const atSyncBoundary = _guestRecoveryAtBoundary();
    if (pending && atSyncBoundary) {
      const ahead = pending.frame != null ? pending.frame - _frameNum : 0;
      if (ahead > 0 && ahead <= SYNC_HOLD_MAX_FRAMES && (_syncTargetFrame > 0 || !pending.held)) {
        // Wait for the snapshot's frame to avoid skipping local inputs. A
        // replacement ahead of a coordinated target keeps the original deadline.
        pending.held = true;
        if (_syncTargetDeadlineAt) _syncTargetFrame = pending.frame;
        else _armSyncTarget(pending.frame);
        if (_runSubstate === RUN_AWAITING_RESYNC) _runSubstate = RUN_NORMAL;
        _syncApplyDeferredAt = 0;
        _syncLog(`sync held: state frame ${pending.frame} is ${ahead} ahead of f=${_frameNum}, applying there`);
      } else {
        // A rejected snapshot has no authority to discard local replay.
        const canInstall = _syncStateCanInstall(pending);
        const replayStep = canInstall ? _syncApplyReplayStep() : null;
        if (replayStep !== 'wait') {
          _pendingResyncState = null;
          if (_runSubstate === RUN_AWAITING_RESYNC) _runSubstate = RUN_NORMAL;
          _clearSyncTarget();
          if (canInstall) {
            applySyncState(
              pending.bytes,
              pending.frame,
              pending.fromProactive,
              pending.recoveryId,
              pending.extras,
              pending.answerFor,
              pending.answerScope,
              pending.proofFor,
              replayStep === 'replace',
            );
          } else {
            _syncApplyDeferredAt = 0;
          }
        }
      }
    } else {
      _syncApplyDeferredAt = 0;
    }
  };

  const COORDINATED_CAPTURE_POLL_MS = 16;
  let _stopScheduledSyncClock = null;
  const _cancelScheduledSyncClock = () => {
    const stop = _stopScheduledSyncClock;
    _stopScheduledSyncClock = null;
    stop?.();
  };
  const _armScheduledSyncClock = () => {
    if (_stopScheduledSyncClock) return;
    const epoch = _syncQueueEpoch;
    const stop = window.KNCore.startEvery(() => {
      if (_stopScheduledSyncClock !== stop) return;
      if (epoch !== _syncQueueEpoch || _phase === PHASE_STOPPED) {
        _cancelScheduledSyncClock();
        return;
      }
      const now = performance.now();
      _scheduledSyncRequests = _scheduledSyncRequests.filter(
        (r) => !r.replayRetry || (now < r.deadlineAt && r.replayRetry.current()),
      );
      if (!_scheduledSyncRequests.length) {
        _cancelScheduledSyncClock();
        return;
      }
      if (_phase !== PHASE_RUNNING || _checkpoint?.busy || (_config?.matchReturn && !_config.matchReturn.playing))
        return;
      // A live browser may be able to answer while frame ticks are stalled.
      // Replay retains exclusive access until its current slice sequence ends.
      const mod = window.EJS_emulator?.gameManager?.Module;
      try {
        if (mod?._kn_get_replay_depth?.() > 0) return;
        const atTarget = _scheduledSyncRequests.some((r) => r.targetFrame <= _frameNum);
        const isConfirmed =
          atTarget && _useCRollback && mod?._kn_get_frame?.() === _frameNum
            ? () => _liveStateConfirmed(mod)
            : undefined;
        _dispatchScheduledSyncs(isConfirmed);
        if (!_scheduledSyncRequests.length) _cancelScheduledSyncClock();
      } catch (error) {
        _syncLog(`coordinated capture wake failed: ${error}`);
      }
    }, COORDINATED_CAPTURE_POLL_MS);
    _stopScheduledSyncClock = stop;
  };

  // Coordinated sync dispatch (host): when the host reaches a scheduled
  // target frame and confirms its inputs, or the request's deadline passes.
  // Requests to multiple guests on the data channel can share one broadcast.
  //
  // `isConfirmed()`: the host's state at this frame is final, not built on
  // predicted inputs that a later rollback would change. A guest that
  // applied a speculative state would diverge again. Only called when a
  // request is pending.
  //
  // I1 (MF3): each request has a wall-clock deadline. If the target frame
  // (or a confirmed state) can't be reached before it, the request is
  // dispatched NOW at the current frame instead. This closes the
  // coord-sync-unreachable deadlock class (spec §MF3, audit §A3/§B1).
  const _dispatchScheduledSyncs = (isConfirmed) => {
    if (
      _playerSlot !== 0 ||
      _scheduledSyncRequests.length === 0 ||
      _pushingSyncState ||
      (typeof _recovery !== 'undefined' && _recovery.publication?.holding())
    )
      return;
    const confirmed = isConfirmed?.() ?? false;
    const _coordNow = performance.now();
    const pastDeadline = (r) => r.deadlineAt && _coordNow >= r.deadlineAt;
    // A request whose target has no open channel stays queued: sending now
    // would be skipped and the request lost. It goes out once the channel
    // opens, or resetPeerState drops it when that peer disconnects (I2).
    const reachable = (r) => {
      const p = _peers[r.targetSid];
      // A request asked over the signaling socket is answered over it, while
      // that socket is connected: Socket.IO buffers an emit made while it is
      // down and sends it on reconnect, by then to an old socket id, after the
      // guest may have asked again.
      const ok = r.transport === 'socket' ? !!p && !!socket?.connected : p?.syncDc?.readyState === 'open';
      if (!ok && !r.unreachableLogged) {
        r.unreachableLogged = true;
        _syncLog(`coord sync held: target ${r.targetSid} has no open channel`);
      }
      return ok;
    };
    // Confirmation skips phantom peers, so for a follow-up (below) it proves
    // nothing while the follow-up's own target is a phantom.
    const confirmedFor = (r) => confirmed && !(r.followUp && _peerPhantom[_peers[r.targetSid]?.slot]);
    const readyToSend = (r) =>
      (r.replayRetry || (confirmedFor(r) && r.targetFrame <= _frameNum) || pastDeadline(r)) && reachable(r);
    // The state already sent can settle while the host predicts newer inputs.
    // A follow-up that still needs a new state keeps the live-frame gate.
    const anyPhantom = Object.values(_peerPhantom).some(Boolean);
    const snapshotConfirmed = (watch) => !!isConfirmed && _sentSnapshotInputsConfirmed(watch);
    const unchanged = _scheduledSyncRequests.filter((r) => {
      if (anyPhantom || !r.followUp || !r.watch?.delivered || r.watch.changed) return false;
      return window.KNCore.syncFollowUp.followUpIsUnneeded(
        r.followUp,
        r.watch.delivered,
        r.watch.changed,
        snapshotConfirmed(r.watch) || (confirmedFor(r) && readyToSend(r)),
      );
    });
    for (const r of unchanged) {
      _syncLog(
        `SYNC-FOLLOW-UP-SKIPPED target=${r.targetSid} frame=${r.watch.frame} request=${r.requestId || 0} ` +
          `follow-up=${r.followUp} confirmation=${snapshotConfirmed(r.watch) ? 'snapshot' : 'live'}: ` +
          'no input that ran before it differed from its prediction',
      );
      if (_followUpWatches.get(r.targetSid) === r.watch) _followUpWatches.delete(r.targetSid);
    }
    if (unchanged.length > 0) _scheduledSyncRequests = _scheduledSyncRequests.filter((r) => !unchanged.includes(r));
    const due = _scheduledSyncRequests.filter(readyToSend);
    if (due.length === 0) return;
    _scheduledSyncRequests = _scheduledSyncRequests.filter((r) => !due.includes(r));
    // A direct socket request interrupted by replay still needs its first
    // answer. Confirmation and follow-up accounting start after capture.
    const coordinated = due.filter((r) => !r.replayRetry);
    for (const r of due) {
      if (r.replayRetry) _answerDirectSyncRequest(r.targetSid, r.requestId, r.replayRetry);
    }
    if (!coordinated.length) return;
    for (const r of coordinated) {
      if (r.targetFrame > _frameNum || !confirmed) {
        _syncLog(
          `COORD-SYNC-TIMEOUT target=${r.targetFrame} f=${_frameNum} confirmed=${confirmed} ` +
            `elapsed=${Math.round(_coordNow - (r.deadlineAt - SYNC_COORD_TIMEOUT_MS))}ms — ` +
            `dispatching at current frame instead`,
        );
      }
    }
    // Broadcast over the data channel if several guests need a sync at once
    // (all at the same lockstep frame); one asked over the socket gets its own.
    const viaSocket = coordinated.filter((r) => r.transport === 'socket');
    const viaChannel = coordinated.filter((r) => r.transport !== 'socket');
    _syncLog(
      `coord sync dispatch: ${coordinated.length} guest(s) at frame ${_frameNum}` +
        `${viaChannel.length > 1 ? ' (broadcast)' : ''}${viaSocket.length > 0 ? ` (${viaSocket.length} over the socket)` : ''}`,
    );
    const requeue = (r, followUp, watch) => {
      _scheduledSyncRequests.push({
        targetFrame: _frameNum,
        targetSid: r.targetSid,
        followUp,
        // Still the answer to the request the first one was for.
        requestId: r.requestId || 0,
        deadlineAt: performance.now() + SYNC_COORD_TIMEOUT_MS,
        // What became of the state it follows (null: send regardless).
        watch: watch ?? null,
        // The way the request came (the signaling socket, or the data channel).
        ...(r.transport ? { transport: r.transport } : {}),
      });
      _armScheduledSyncClock();
    };
    // Confirmation skips phantom peers, so a state sent while a target is a
    // phantom is not confirmed for that target.
    const unconfirmedFor = new Set(
      coordinated.filter((r) => !confirmed || _peerPhantom[_peers[r.targetSid]?.slot]).map((r) => r.targetSid),
    );
    const epoch = _syncQueueEpoch;
    // Each guest numbers its own requests: one number per target. A sync the
    // host scheduled for its own reasons has none.
    const requestIdsOf = (group) => {
      const ids = {};
      for (const r of group) if (r.requestId) ids[r.targetSid] = r.requestId;
      return ids;
    };
    const afterPush = (group, gens) => (skipped) => {
      group.forEach((r, i) => {
        // Gone, reset (reconnect) or match stopped since: resetPeerState's job.
        if (!_peers[r.targetSid] || epoch !== _syncQueueEpoch || gens[i] !== (_syncQueueGen[r.targetSid] || 0)) return;
        // The guest asked again while this push was in flight; its newer
        // request replaces this one.
        if (_scheduledSyncRequests.some((q) => q.targetSid === r.targetSid)) return;
        // A direct answer to this guest is on its way (queued behind this
        // push): it owns the next follow-up, for the state the guest ends on.
        // Requeued here, this older one would stand in its place as
        // `replaced` and carry the older request number.
        if (_directAnswerNewest.has(r.targetSid)) {
          _syncLog(`coord sync to ${r.targetSid}: superseded by a newer direct answer, not re-queued`);
          return;
        }
        // An unsent capture on a reachable route could be taken again every
        // tick. Count it against the follow-up limit; a closed route waits
        // for reachability instead.
        if ((skipped == null || skipped.includes(r.targetSid)) && reachable(r)) {
          const n = (r.followUp || 0) + 1;
          if (n <= SYNC_FOLLOW_UP_MAX) {
            _syncLog(`coord sync to ${r.targetSid} did not go out; re-queued (${n})`);
            requeue(r, n, null);
          } else _syncLog(`coord sync to ${r.targetSid} did not go out; follow-ups exhausted`);
        } else if (skipped === null || skipped?.includes(r.targetSid)) {
          // A channel can close while the state is being compressed; the
          // send then skips that target. Put its request back unchanged so
          // it goes out when reachable.
          _syncLog(`coord sync re-queued: send to ${r.targetSid} did not go out`);
          requeue(r, r.followUp || 0, null);
        } else if (unconfirmedFor.has(r.targetSid)) {
          // A state sent unconfirmed can still change here through a later
          // rollback, leaving the guest on a state the host no longer has.
          // Follow up with a fresh sync; each goes out once confirmed or at
          // its deadline, at most SYNC_FOLLOW_UP_MAX in a row (I1).
          const n = (r.followUp || 0) + 1;
          if (n <= SYNC_FOLLOW_UP_MAX) requeue(r, n, _followUpWatches.get(r.targetSid));
          else _syncLog(`coord sync follow-ups exhausted for ${r.targetSid}`);
        }
      });
    };
    const push = (group, targetSid, extra = {}) => {
      const gens = group.map((r) => _syncQueueGen[r.targetSid] || 0);
      const watchFor = group.filter((r) => unconfirmedFor.has(r.targetSid)).map((r) => r.targetSid);
      return Promise.resolve(
        pushSyncState(targetSid, false, { requestIds: requestIdsOf(group), watchFor, ...extra }),
      ).then(afterPush(group, gens));
    };
    // Over the data channel: one push, a broadcast when several are due.
    if (viaChannel.length > 0) push(viaChannel, viaChannel.length === 1 ? viaChannel[0].targetSid : null);
    // Over the signaling socket: one push per guest, the way it asked.
    for (const r of viaSocket) push([r], r.targetSid, { transport: 'socket', reason: 'socket-follow-up' });
  };
  const SYNC_FOLLOW_UP_MAX = 3;

  // A direct request (`sync-request-full`, no target frame: the guest's
  // BOOT-SYNC after a late join, a reconnect, a visibility or network change)
  // is answered at once, at the frame the host has reached. A state taken
  // there while an input it consumed was still predicted (a peer's, a
  // phantom's) can change through a later rollback, so every direct answer is
  // watched and followed up like a coordinated answer. Whether it was
  // confirmed is decided by _dispatchScheduledSyncs once the state was
  // actually taken (a push queued behind another is taken later), not here:
  // the follow-up is skipped when the frame is confirmed with no phantom, the
  // state was delivered and no prediction differed; otherwise it is sent once
  // confirmed or at its deadline, within SYNC_FOLLOW_UP_MAX. Unwatched, such
  // an answer was final, and a late joiner played on split for the rest of
  // the match (specs/sync_follow_up.qnt, DIRECT_WATCHED).
  const _answerDirectSyncRequest = (sid, requestId, via = {}) => {
    if (via.replayDeadlineAt && !via.current?.()) return;
    if (_holdReconnectHostAnswer(sid, requestId, via)) return;
    const requestIds = { [sid]: requestId };
    // Over the socket (handleSocketSyncRequest) the answer and its follow-up
    // go the way the request came.
    const transport = via.transport === 'socket' ? 'socket' : undefined;
    const epoch = _syncQueueEpoch;
    const gen = _syncQueueGen[sid] || 0;
    const peer = _peers[sid];
    const socketId = transport && socket?.id;
    const requestChannel = via.requestChannel ?? peer?.dc;
    const syncChannel = via.syncChannel ?? peer?.syncDc;
    const current = () =>
      !!peer && peer === _peers[sid] && epoch === _syncQueueEpoch && gen === (_syncQueueGen[sid] || 0);
    const transportCurrent = () =>
      transport === 'socket'
        ? current() && socket?.connected && socket.id === socketId
        : current() &&
          peer.dc === requestChannel &&
          requestChannel?.readyState === 'open' &&
          peer.syncDc === syncChannel &&
          syncChannel?.readyState === 'open';
    // This answer supersedes any follow-up still queued for an earlier one to
    // this guest (a request asked again over the socket after its data-channel
    // answer stalled): it gets its own, the way it asked.
    const superseded = _scheduledSyncRequests.filter(
      (q) => q.targetSid === sid && (q.followUp > 0 || q.replayRetry),
    ).length;
    if (superseded > 0) {
      _scheduledSyncRequests = _scheduledSyncRequests.filter(
        (q) => !(q.targetSid === sid && (q.followUp > 0 || q.replayRetry)),
      );
      _syncLog(`SYNC-FOLLOW-UP-DIRECT target=${sid}: ${superseded} queued capture(s) superseded by a new answer`);
    }
    let replayRefused = false;
    const token = { replayRetry: !!via.replayDeadlineAt };
    const options = {
      requestIds,
      watchFor: via.reconnectDebt ? [] : [sid],
      ...(transport ? { transport, reason: via.reason } : {}),
      ...(via.reconnectDebt ? { reconnectDebt: via.reconnectDebt, pending: via.pending } : {}),
    };
    if (!via.reconnectDebt && (socketId || requestChannel))
      options.onReplayActive = () => {
        replayRefused = true;
      };
    if (via.replayDeadlineAt)
      options.replayRetry = {
        current: () => transportCurrent() && _directAnswerNewest.get(sid) === token,
        deadlineAt: via.replayDeadlineAt,
      };
    // Answers to one guest asked while a push is in flight share the queued
    // push behind it, whose state is taken last. Only the newest answer's
    // completion schedules the follow-up, with that state's watch and that
    // request's number: an older one finishing first would follow up its own
    // state's watch, and the newer answer, finding that follow-up queued,
    // would add none for the state the guest ends on (from #307).
    _directAnswerNewest.set(sid, token);
    Promise.resolve(pushSyncState(sid, false, options)).then((skipped) => {
      if (via.reconnectDebt?.request === via.pending && via.pending) {
        via.pending.dispatching = false;
        if (typeof skipped?.includes === 'function' && !skipped.includes(sid)) {
          // Handoff is not native apply. Retain permission for a request
          // from the same current generation until the original deadline.
          via.reconnectDebt.lastHandoffId = via.pending.id;
          via.reconnectDebt.request = null;
        }
      }
      if (_directAnswerNewest.get(sid) !== token) return;
      _directAnswerNewest.delete(sid);
      if (via.reconnectDebt) return; // only an explicit retry asks for another protected state
      // Still the guest it was sent to: not gone, reset (reconnect) or a
      // match stopped since (those are resetPeerState's job).
      const sent = skipped != null && !skipped.includes(sid);
      // A newer request from this guest replaces the follow-up.
      const replaced = _scheduledSyncRequests.some((q) => q.targetSid === sid);
      const stillCurrent = current();
      if (replayRefused && !replaced && transportCurrent()) {
        const deadlineAt = via.replayDeadlineAt ?? performance.now() + SYNC_COORD_TIMEOUT_MS;
        if (performance.now() < deadlineAt) {
          _scheduledSyncRequests.push({
            targetSid: sid,
            targetFrame: _frameNum,
            requestId,
            deadlineAt,
            transport,
            replayRetry: {
              transport,
              reason: via.reason,
              requestChannel,
              syncChannel,
              current: transportCurrent,
              replayDeadlineAt: deadlineAt,
            },
          });
          _syncLog(
            `${transport === 'socket' ? 'socket' : 'channel'} sync deferred through replay: target=${sid} request=${requestId || 0}`,
          );
          _armScheduledSyncClock();
          return;
        }
      }
      const targetPhantom = !!_peerPhantom[_peers[sid]?.slot];
      const rules = window.KNCore.syncFollowUp;
      if (!rules.directFollowUpDue(stillCurrent, sent, replaced, targetPhantom)) {
        // Not sent: the guest asks again, and the watch follows nothing.
        if (rules.directWatchIsStale(stillCurrent, sent, replaced)) _followUpWatches.delete(sid);
        if (stillCurrent && sent && targetPhantom)
          _syncLog(`SYNC-FOLLOW-UP-DIRECT target=${sid}: a phantom, its recovery resyncs it`);
        return;
      }
      _syncLog(`SYNC-FOLLOW-UP-DIRECT target=${sid} request=${requestId || 0}: answered, follow-up scheduled`);
      _scheduledSyncRequests.push({
        targetFrame: _frameNum,
        targetSid: sid,
        followUp: 1,
        requestId: requestId || 0,
        deadlineAt: performance.now() + SYNC_COORD_TIMEOUT_MS,
        watch: _followUpWatches.get(sid) ?? null,
        ...(transport ? { transport } : {}),
      });
      _armScheduledSyncClock();
    });
  };

  const _captureSentSnapshotInputs = (frame, delay) => {
    const through = frame - 1 - delay;
    // Keep the live rollback window even if a prior delay admits newer inputs.
    const start = frame - 1 - DELAY_FRAMES - KN_MAX_VISIBLE_ROLLBACK_DEPTH - DELAY_FRAMES;
    const peers = getInputPeers().map((peer) => {
      const { slot } = peer;
      return { peer, slot, dc: peer.dc, history: _remoteInputs[slot], floor: _inputFloor(slot) };
    });
    return { through, start, peers, nativeInit: _rbInitFrame, confirmedAtHandoff: false };
  };

  const _sentSnapshotInputsConfirmed = ({ frame, inputs }, atHandoff = false) => {
    if (!inputs || frame > _frameNum || inputs.nativeInit !== _rbInitFrame) return false;
    if (!atHandoff && !inputs.confirmedAtHandoff) return false;
    const { through, start, peers } = inputs;
    const currentPeers = getInputPeers();
    if (currentPeers.length !== peers.length || _pendingCInputs.some((input) => input.frame <= through)) return false;
    for (const { peer, slot, dc, history, floor } of peers) {
      if (!currentPeers.includes(peer) || peer.slot !== slot || peer.dc !== dc || _peerPhantom[slot]) return false;
      if (!history || history !== _remoteInputs[slot]) return false;
      if (!atHandoff) continue;
      if (floor !== _inputFloor(slot)) return false;
      for (let f = Math.max(floor, start); f <= through; f++) {
        if (history[f] === undefined || history[f] === KNShared.ZERO_INPUT) return false;
      }
    }
    return true;
  };

  const _settleSentSnapshotInputs = (sid, slot, frame) => {
    const watch = _followUpWatches.get(sid);
    // After the floor advances, new packets below it need not reach C.
    if (watch?.frame === frame && !watch.changed && _sentSnapshotInputsConfirmed(watch, true)) {
      watch.inputs.confirmedAtHandoff = true;
    }
    _settleInputsBefore(slot, frame);
  };

  // True when this peer's live state at the start of _frameNum is final: no
  // replay in flight or pending, and every input it consumed is real. Frames
  // before _frameNum applied inputs up to _frameNum - 1 - DELAY_FRAMES. An
  // input older than the rollback window can no longer change the state, so
  // each live peer needs every input in the window up to that frame present
  // (the newest received frame alone can hide a gap) and fed to C (a queued
  // one could still trigger a rollback). Used by the host's sync dispatch and
  // by the GAMEPLAY→MENU C-rollback shutdown.
  const _liveStateConfirmed = (mod, peers) => {
    if (mod?._kn_get_replay_depth?.() > 0) return false;
    if ((mod?._kn_peek_pending_rollback?.() ?? -1) >= 0) return false;
    const lastUsed = _frameNum - 1 - DELAY_FRAMES;
    if (_pendingCInputs.some((i) => i.frame <= lastUsed)) return false;
    return _missingConsumedInputs(peers).length === 0;
  };
  // The earliest consumed remote input each live peer still lacks (absent,
  // or fabricated as ZERO_INPUT) in the window _liveStateConfirmed checks.
  const _missingConsumedInputs = (peers = getInputPeers()) => {
    const lastUsed = _frameNum - 1 - DELAY_FRAMES;
    // Frames applied before a deferred init ran on the lockstep path, which
    // deletes each remote input once applied (same floor as the gap check).
    const windowStart = lastUsed - KN_MAX_VISIBLE_ROLLBACK_DEPTH - DELAY_FRAMES;
    const missing = [];
    for (const p of peers) {
      if (_peerPhantom[p.slot]) continue;
      const firstInWindow = Math.max(_inputFloor(p.slot), windowStart);
      const got = _remoteInputs[p.slot];
      if (!got) {
        missing.push({ peer: p, frame: firstInWindow });
        continue;
      }
      for (let f = firstInWindow; f <= lastUsed; f++) {
        if (got[f] === undefined || got[f] === KNShared.ZERO_INPUT) {
          missing.push({ peer: p, frame: f });
          break;
        }
      }
    }
    return missing;
  };

  // Our own tick loop freezing (both tabs of a busy machine, a debugger, a
  // throttled tab) stops the peer-staleness clocks from being meaningful:
  // we weren't processing their inputs either. Without this, a shared
  // freeze ends with PEER-PHANTOM on a live peer, we predict past it, and
  // its late inputs land deeper than the rollback cap
  // (DEEP-MISPREDICT-SKIP). Shift those clocks forward by the gap, never
  // past now. I1 still holds: a peer that stays quiet after we resume
  // times out on the normal schedule.
  const _creditLocalFreeze = () => {
    const now = performance.now();
    const gap = _lastTickEnterAt > 0 ? now - _lastTickEnterAt : 0;
    _lastTickEnterAt = now;
    if (gap < LOCAL_FREEZE_CREDIT_MS) return;
    // A hidden tab ticks about once a second by design, while its message
    // handlers keep running and record peer activity, so its gaps aren't a
    // freeze. Crediting them would keep a dead peer from ever timing out.
    if (typeof document !== 'undefined' && document.hidden) return;
    for (const s of Object.keys(_peerLastAdvanceTime)) {
      _peerLastAdvanceTime[s] = Math.min(now, _peerLastAdvanceTime[s] + gap);
    }
    for (const [slot, startedAt] of _rbInputStallAt) {
      _rbInputStallAt.set(slot, Math.min(now, startedAt + gap));
    }
    // M5: credit each peer's DC ack clock so a local hitch does not trip
    // DC-FALLBACK reason=ack-stale on healthy peers.
    for (const peer of Object.values(_peers)) {
      if (peer.lastAckAdvanceTime > 0) peer.lastAckAdvanceTime = Math.min(now, peer.lastAckAdvanceTime + gap);
    }
    // M4: credit MF6 watchdog clock so a local freeze does not immediately fire TICK-STUCK.
    if (_tickStuckLastAdvanceAt > 0) _tickStuckLastAdvanceAt = Math.min(now, _tickStuckLastAdvanceAt + gap);
    // The lockstep wait drops a player at its deadline too (specs/tick_deadlines.qnt).
    for (const [slot, startedAt] of _lockstepWaitAt) {
      _lockstepWaitAt.set(slot, Math.min(now, startedAt + gap));
    }
    // The pacing throttle's deadline drops a peer too, and is checked on this
    // tick before the throttle can end (specs/tick_deadlines.qnt): a page
    // that froze while held back would drop a peer that never stopped sending.
    if (_pacingThrottleStartAt > 0) _pacingThrottleStartAt = Math.min(now, _pacingThrottleStartAt + gap);
    _syncLog(`LOCAL-FREEZE f=${_frameNum} gap=${Math.round(gap)}ms — peer staleness clocks credited`);
  };

  const _trainingPeerMask = () => {
    if (
      !_config?.trainingAuthorization?.() ||
      !socket?.connected ||
      _phase !== PHASE_RUNNING ||
      !_useCRollback ||
      _rbInitFrame < 0 ||
      _frameNum <= _rbInitFrame + BOOT_GRACE_FRAMES ||
      document.hidden ||
      window.EJS_emulator?.paused ||
      window._rbPendingInit ||
      (_config.matchReturn && !_config.matchReturn.playing) ||
      _lastUsersUpdated?.hostReturnDeadline ||
      _lateJoinHoldsFrame() ||
      _joinHold ||
      _checkpoint?.holdsFrame ||
      _cutRerun ||
      _ownerRepair ||
      _pendingResyncState ||
      _resyncRequestInFlight ||
      _owedResync ||
      _lifecycleResyncPending ||
      _syncTargetFrame >= 0 ||
      _catchUpTo >= 0 ||
      _coreFatalError ||
      _hostMatchUnverified() ||
      !_activeRoster?.has(_playerSlot)
    )
      return 0;
    const { scene, status } = _readSmashSceneStatus();
    if (scene !== 22 || status !== 1) return 0;
    let mask = 0;
    const peers = getInputPeers();
    if (peers.length !== _activeRoster.size - 1) return 0;
    for (const peer of peers) {
      if (peer.synthetic || peer.reconnecting || _peerPhantom[peer.slot] || peer.dc?.readyState !== 'open') return 0;
      mask |= 1 << peer.slot;
    }
    return mask;
  };

  const _networkQualityWindowUsable = () => {
    if (
      _phase !== PHASE_RUNNING ||
      !_useCRollback ||
      _predictionsPaused ||
      _externalTickPaused ||
      _isSpectator ||
      _rbTransport !== 'dual' ||
      _rbInitFrame < 0 ||
      _frameNum <= _rbInitFrame + BOOT_GRACE_FRAMES ||
      document.hidden ||
      window.EJS_emulator?.paused ||
      _coreFatalError ||
      window._rbPendingInit ||
      (_config.matchReturn && !_config.matchReturn.playing) ||
      _lastUsersUpdated?.hostReturnDeadline ||
      _lateJoinHoldsFrame() ||
      _joinHold ||
      _checkpoint?.holdsFrame ||
      _cutRerun ||
      _ownerRepair ||
      _pendingResyncState ||
      _resyncRequestInFlight ||
      _owedResync ||
      _lifecycleResyncPending ||
      _syncTargetFrame >= 0 ||
      _catchUpTo >= 0 ||
      _hostMatchUnverified() ||
      _activeRoster?.size !== 2
    )
      return false;
    const game = _config?.gameId;
    return (game === 'ssb64' || game === 'smash-remix') && NetplayRollbackApi.isInMatch();
  };

  const _networkQualitySource = () => {
    if (!_networkQualityWindowUsable()) return null;
    const peers = getInputPeers();
    const peer = peers[0];
    if (
      peers.length !== 1 ||
      peer.synthetic ||
      peer.reconnecting ||
      _peerPhantom[peer.slot] ||
      peer.dc?.readyState !== 'open' ||
      !peer.rbDcUnreliable ||
      peer.rbDc?.readyState !== 'open'
    )
      return null;
    const failedRollbacks = window.EJS_emulator?.gameManager?.Module?._kn_get_failed_rollbacks?.();
    if (!Number.isInteger(failedRollbacks) || failedRollbacks < 0) return null;
    return {
      ordered: peer.dc,
      fast: peer.rbDc,
      epoch: _syncQueueEpoch,
      resyncs: _resyncCount,
      request: _resyncRequestId,
      failedRollbacks,
      frame: _frameNum,
      rtt: peer.rttSamples ?? [],
    };
  };

  const tick = () => {
    _executionTiming?.enter(_tickNextAt + TICK_TARGET_MS, true);
    _tickEnteredCount = (_tickEnteredCount || 0) + 1;
    _tickReplayOnly = false;
    if (_networkQualityShadow?.observing && !_networkQualityWindowUsable()) _networkQualityShadow.clear();
    _trainingCapture?.observe(_syncQueueEpoch, _trainingPeerMask(), _frameNum, DELAY_FRAMES);
    _chk('enter');
    if (_phase !== PHASE_RUNNING) {
      _lastTickEnterAt = 0;
      _markTickReturn('skip:phase');
      return;
    }
    _chk('post-phase');
    if (_playerSlot > 0 && !_isSpectator && _lastUsersUpdated?.hostReturnDeadline && !hostGameConnected()) {
      _markTickReturn('waiting-for-host-return');
      return;
    }
    if (_config?.matchReturn && !_config.matchReturn.playing) {
      if (window._rbPendingInit && !_guestStart('match return')) return;
      if (_useCRollback) _installMatchSave();
      return;
    }
    _checkpointStart();
    if (_checkpoint?.holdsFrame) {
      _trainingCapture?.pause();
      _markTickReturn('checkpoint');
      return;
    }
    _creditLocalFreeze();
    _flushResendLogs();
    _checkStateTransition();
    _chk('post-state-transition');

    // MF6: Detection-only watchdog. Logs TICK-STUCK with a rich
    // diagnostic snapshot when the frame counter has not advanced
    // for longer than the warn / error thresholds. Takes NO recovery
    // action — the user still sees the freeze, and the fix belongs
    // in whichever MF category covers the root cause. Skipped while
    // an admission hold or document.hidden (both are legitimate
    // pauses). See docs/netplay-invariants.md.
    const _tickNow = performance.now();
    if (!_lateJoinHoldsFrame() && !(typeof document !== 'undefined' && document.hidden)) {
      if (_frameNum !== _tickStuckLastFrame) {
        _tickStuckLastFrame = _frameNum;
        _tickStuckLastAdvanceAt = _tickNow;
        _tickStuckWarnFired = false;
        _tickStuckErrorFired = false;
      } else if (_tickStuckLastAdvanceAt > 0) {
        const _stuckMs = _tickNow - _tickStuckLastAdvanceAt;
        if (_stuckMs > TICK_STUCK_ERROR_MS && !_tickStuckErrorFired) {
          _tickStuckErrorFired = true;
          _emitTickStuckSnapshot('error', _stuckMs);
        } else if (_stuckMs > TICK_STUCK_WARN_MS && !_tickStuckWarnFired) {
          _tickStuckWarnFired = true;
          _emitTickStuckSnapshot('warn', _stuckMs);
        }
      }
    }

    if (_lateJoinHoldsFrame()) {
      _markTickReturn('skip:late-join-pause');
      return;
    }
    // A guest runs no frame until its C engine is armed with the host's delay
    // at the frame it is on (specs/engine_start.qnt). Each tick asks
    // KNCore.guestStartStep: arm, wait, or stop and say so (I1, MF2: the wait
    // ends at RB_INIT_TIMEOUT_MS). See docs/netplay-invariants.md §I1.
    if (window._rbPendingInit) {
      // Keep the reliable input stream alive while the guest waits, so the
      // host hears this page's frame and does not count it stale.
      _sendPendingRollbackInitInput();
      if (!_guestStart('tick')) {
        _markTickReturn(_coreFatalError ? 'skip:start-failed' : 'skip:rb-pending-init');
        return;
      }
    }

    if (_pendingResyncState && _guestRecoveryHoldsFrame()) {
      _markTickReturn('skip:guest-recovery-boundary');
      return;
    }
    if (
      !_pendingResyncState &&
      _syncTargetFrame > 0 &&
      _frameNum >= _syncTargetFrame &&
      _runSubstate !== RUN_AWAITING_RESYNC
    ) {
      _runSubstate = RUN_AWAITING_RESYNC;
      _awaitingResyncAt = performance.now();
      _syncLog(`coord stall at frame ${_frameNum} (target=${_syncTargetFrame}) — waiting for state`);
    }

    if (_coreFatalError) return; // sync application may have failed after loading native state
    // A removed player's cut heard after this page ran frames it changes:
    // they run again here, at the frame boundary (_serviceCutRerun).
    if (_cutRerun) {
      _serviceCutRerun();
      if (_coreFatalError) return;
    }
    _chk('post-sync-target');

    // ── Rollback-mode peer stall freeze ─────────────────────────────────
    // Pacing decisions (stall, safety freeze, soft throttle) skip frame
    // advance but must NOT skip input send — otherwise both peers starve
    // each other and deadlock. Set this flag, send inputs, then check it.
    let _skipFrameAdvance = _runSubstate === RUN_AWAITING_RESYNC;
    const activePeers = getActivePeers();
    const menuStartBarrier = updateMenuStartBarrier(activePeers, _tickNow);
    const menuStartBarrierPending = _menuStartBarrierPending();
    if (menuStartBarrier.freezeFrame) {
      _skipFrameAdvance = true;
    }
    _chk('post-barrier');

    // If any input peer hasn't advanced for ROLLBACK_STALL_MS, freeze the
    // local simulation instead of predicting forward. This is essentially
    // "lockstep stall, but only when rollback prediction would be hopeless"
    // — rollback still handles normal jitter invisibly, but a prolonged
    // network hiccup (WiFi roaming between APs, NAT rebind, radio loss)
    // converts what would be cascading-rollback catastrophe into a brief
    // freeze that feels like a stall and recovers cleanly when inputs
    // return. Threshold is well below PEER_DEAD_MS (5s) so we catch the
    // problem before pacing throttle + ring overflow spiral starts.
    //
    // Skipped outside rollback mode (lockstep handles missing input via
    // its own mechanism) and during warmup.
    if (_useCRollback && !menuStartBarrierPending && _frameNum >= FRAME_PACING_WARMUP) {
      const nowStall = performance.now();
      const stallPeers = getInputPeers();
      const stallApplyFrame = _frameNum - DELAY_FRAMES;
      for (const p of stallPeers) {
        if (_peerPhantom[p.slot] || stallApplyFrame < _admissionInputFloor(p.slot)) continue;
        const last = _peerLastAdvanceTime[p.slot];
        if (last === undefined) continue;
        const stale = nowStall - last;
        if (stale >= ROLLBACK_STALL_MS) {
          // Short-circuit: even if _peerLastAdvanceTime is stale,
          // _peerLastAdvanceTime only tracks "newest peer frame seen
          // at main" — it can lag behind the ring's actual content
          // when the apply-side rolled back (worker-coproc Mode 2)
          // and incoming peer inputs at frames ≤ pre-rollback peak
          // get rejected by the freshness check at line ~6229. If
          // the ring DOES have an input for the current apply_frame,
          // the engine doesn't need to stall — it has what it needs
          // to advance. This breaks the post-rollback deadlock
          // observed in Mode 2 without affecting genuine peer-dead
          // cases (in those, ring is empty for current apply_frame).
          if (stallApplyFrame >= 0 && _remoteInputs[p.slot]?.[stallApplyFrame] !== undefined) {
            // Bump _peerLastAdvanceTime so the next tick doesn't re-
            // hit this branch; treat the present-in-ring input as
            // proof of recent peer activity even if its recvFrame was
            // stale-rejected.
            _peerLastAdvanceTime[p.slot] = nowStall;
            continue;
          }
          if (_runSubstate !== RUN_RB_STALL) {
            _runSubstate = RUN_RB_STALL;
            _rollbackStallStart = nowStall;
            _syncLog(
              `ROLLBACK-STALL start slot=${p.slot} staleMs=${stale.toFixed(0)} — freezing sim until input returns`,
            );
          }
          _skipFrameAdvance = true;
          break;
        }
      }
      // Release stall only if no peer triggered it this frame.
      // (If the for-loop broke out after setting _skipFrameAdvance, a peer
      // IS stalled and we must NOT release.)
      if (_runSubstate === RUN_RB_STALL && !_skipFrameAdvance) {
        const stallDuration = nowStall - _rollbackStallStart;
        if (_runSubstate === RUN_RB_STALL) _runSubstate = RUN_NORMAL;
        _rollbackStallStart = 0;
        _syncLog(`ROLLBACK-STALL end durationMs=${stallDuration.toFixed(0)}`);
      }
    }

    // ── Frame pacing (GGPO-style frame advantage cap) ────────────────────
    // Prevents the faster machine from outrunning the slower one's input stream.
    // Skip during warmup — connection is still stabilizing.
    if (!menuStartBarrierPending && _frameNum >= FRAME_PACING_WARMUP) {
      const inputPeersForPacing = getInputPeers();
      if (inputPeersForPacing.length > 0) {
        // Detect phantom peers — those that haven't advanced for PEER_DEAD_MS
        const nowPacing = performance.now();
        for (const p of inputPeersForPacing) {
          if (_frameNum - DELAY_FRAMES < _admissionInputFloor(p.slot)) continue;
          if (!_peerPhantom[p.slot] && _peerLastAdvanceTime[p.slot] !== undefined) {
            if (nowPacing - _peerLastAdvanceTime[p.slot] >= PEER_DEAD_MS) {
              _setPacingPhantom(p.slot);
              _syncLog(
                `PEER-PHANTOM slot=${p.slot} lastAdvance=${_peerLastAdvanceTime[p.slot].toFixed(0)} staleSec=${((nowPacing - _peerLastAdvanceTime[p.slot]) / 1000).toFixed(1)} — excluded from pacing`,
              );
              // Notify UI that a peer has been dropped
              window.dispatchEvent(
                new CustomEvent('kn-peer-phantom', { detail: { slot: p.slot, matchId: _config?.matchId } }),
              );
            }
          }
        }
        // Exclude phantom peers from frame pacing — they're dead and shouldn't throttle us
        let minRemoteFrame = Infinity;
        let activePacingPeers = 0;
        for (const p of inputPeersForPacing) {
          if (_peerPhantom[p.slot] || _frameNum - DELAY_FRAMES < _admissionInputFloor(p.slot)) continue;
          const rf = _lastRemoteFramePerSlot[p.slot] ?? -1;
          if (rf < minRemoteFrame) minRemoteFrame = rf;
          activePacingPeers++;
        }
        // If no active pacing peers remain, release any active cap
        if (activePacingPeers === 0 && _runSubstate === RUN_PACING) {
          if (_runSubstate === RUN_PACING) _runSubstate = RUN_NORMAL;
          _pacingThrottleStartAt = 0;
          if (window._knLastPhantomReleaseFrame !== _frameNum) {
            window._knLastPhantomReleaseFrame = _frameNum;
            _syncLog('PACING-THROTTLE released — all peers phantom');
          }
        }
        // With nobody left to be ahead of there is no advantage. Left at its
        // last value it kept the C engine's pacing gate shut for the whole
        // time this page ran alone (see the solo re-run after _kn_pre_tick).
        if (activePacingPeers === 0) _frameAdvRaw = 0;
        if (activePacingPeers > 0 && minRemoteFrame >= 0) {
          _frameAdvRaw = _frameNum - minRemoteFrame;

          // ── GGPO safety freeze ────────────────────────────────────────
          // Hard cap: never advance past rollbackMax - 2 frames ahead of
          // the oldest confirmed remote input. This makes DEEP-MISPREDICT-
          // SKIP and FAILED-ROLLBACK unreachable — any misprediction will
          // always have a valid ring slot to restore from. The -2 margin
          // accounts for the 1-frame pipeline delay between detecting a
          // misprediction and acting on it in kn_pre_tick.
          //
          // This fires BEFORE the soft proportional throttle below.
          // On good networks it never triggers (soft throttle keeps
          // advantage at delay+1..2). On bad WiFi it causes a brief
          // freeze instead of a permanent desync.
          // Skip safety freeze during initial boot convergence (first 300
          // frames after rollback init). During boot, both emulators run ~120
          // frames independently before input exchange begins — the host can
          // race 100+ frames ahead, which would permanently trigger the freeze
          // even though the input pipeline hasn't converged yet.
          // BF4: reduced from 300 to 120 — N64 boot sequence stabilizes by ~120 frames.
          // Matches BOOT_GRACE_FRAMES and MIN_BOOT_FRAMES constants.
          const _rbConverged = _rbInitFrame >= 0 && _frameNum - _rbInitFrame > BOOT_GRACE_FRAMES && _inGameplay;
          if (_rbConverged && !_rbConvergedLogged) {
            _rbConvergedLogged = true;
            _syncLog(
              `PACING-CONVERGED f=${_frameNum} initF=${_rbInitFrame} fAdv=${_frameAdvRaw} rbMax=${_rbRollbackMax}`,
            );
          }
          const alpha = _frameAdvRaw > _frameAdvantage ? FRAME_ADV_ALPHA_UP : FRAME_ADV_ALPHA_DOWN;
          _frameAdvantage = _frameAdvantage * (1 - alpha) + _frameAdvRaw * alpha;

          _pacingAdvSum += _frameAdvantage;
          _pacingAdvCount++;
          if (_frameAdvantage > _pacingMaxAdv) _pacingMaxAdv = _frameAdvantage;

          // ── I1: Pacing throttle wall-clock deadline ────────────────────
          // If the throttle has been continuously active for longer than
          // PACING_THROTTLE_TIMEOUT_MS, the slowest peer's inputs have
          // stopped arriving (DC died, peer crashed, Safari suspended JS).
          // Force-mark the slowest peer as phantom to release pacing.
          // Without this, a dead DC + broken phantom detection = permanent
          // freeze (match f0566d95: host stuck at f=187 for 41s until
          // Socket.IO heartbeat timeout disconnected it).
          if (_runSubstate === RUN_PACING && _pacingThrottleStartAt > 0) {
            const _pacingStallMs = nowPacing - _pacingThrottleStartAt;
            if (_pacingStallMs >= PACING_THROTTLE_TIMEOUT_MS) {
              // Find the peer holding minRemoteFrame and force-phantom it
              let slowestSlot = -1;
              for (const p of inputPeersForPacing) {
                if (_peerPhantom[p.slot] || _frameNum - DELAY_FRAMES < _admissionInputFloor(p.slot)) continue;
                const rf = _lastRemoteFramePerSlot[p.slot] ?? -1;
                if (rf === minRemoteFrame) {
                  slowestSlot = p.slot;
                  break;
                }
              }
              _syncLog(
                `PACING-THROTTLE-TIMEOUT f=${_frameNum} stalledMs=${Math.round(_pacingStallMs)} ` +
                  `slowestSlot=${slowestSlot} minRemote=${minRemoteFrame} fAdv=${_frameAdvRaw} — ` +
                  `force-releasing pacing (I1 deadline)`,
              );
              if (slowestSlot >= 0) {
                _setPacingPhantom(slowestSlot);
                _syncLog(
                  `PEER-PHANTOM slot=${slowestSlot} reason=pacing-timeout stalledMs=${Math.round(_pacingStallMs)} — excluded from pacing`,
                );
                window.dispatchEvent(
                  new CustomEvent('kn-peer-phantom', { detail: { slot: slowestSlot, matchId: _config?.matchId } }),
                );
              }
              if (_runSubstate === RUN_PACING) _runSubstate = RUN_NORMAL;
              _pacingThrottleStartAt = 0;
              _skipFrameAdvance = false;
            }
          }
        }
      }
    }

    // FPS counter — game-frame advance rate over a 1s window. Sampling on
    // _frameNum (not on tick count) means stalls and replay overhead show up
    // honestly. At 200ms RTT lockstep this reads ~24 fps, rollback ~40 fps —
    // the actual engine throughput, not the 60 Hz tick pump rate.
    const now = performance.now();
    if (_fpsFrameAtWindowStart < 0) {
      _fpsFrameAtWindowStart = _frameNum;
      _fpsLastTime = now;
    } else if (now - _fpsLastTime >= 1000) {
      const advanced = _frameNum - _fpsFrameAtWindowStart;
      _fpsCurrent = Math.max(0, advanced);
      _fpsFrameAtWindowStart = _frameNum;
      _fpsLastTime = now;
    }

    // Send local input for current frame to ALL open peer DCs.
    // Each packet includes an ack of the highest frame we've received from that peer.
    //
    // Input history is bounded. Dual always sends the current input on the
    // ordered channel and can repair recent gaps on the fast channel.
    if (_lateJoinInputBootstrapUntilFrame >= 0 && _frameNum >= _lateJoinInputBootstrapUntilFrame) {
      _syncLog(`late-join input bootstrap ended at f=${_frameNum}`);
      _lateJoinInputBootstrapUntilFrame = -1;
    }
    const suppressLateJoinBootstrapInput = _lateJoinBootstrapSuppressesLocalInput();
    const suppressEjsPausedInput = !!window.EJS_emulator?.paused;
    const nowInput = performance.now();
    const lifecycleGuardTimedOut =
      _lifecycleResyncPending && nowInput - _lifecycleResyncStartedAt >= LIFECYCLE_RESYNC_PENDING_TIMEOUT_MS;
    // The guard holds the player's input; the timeout gives the input back.
    // It does not let the request go: that is the request's own deadline
    // (_checkResyncRequestDeadline, I1), which asks again for an owed resync.
    // Letting it go here cut short the deadline's ask again, sent with this
    // guard still armed (specs/resync_reask.qnt, GUARD_LETS_GO).
    if (lifecycleGuardTimedOut) _clearLifecycleResyncGuard('lifecycle resync guard timeout');
    const suppressResumeGuardInput = _resumeSuppressesLocalInput(nowInput);
    if ((suppressEjsPausedInput || suppressResumeGuardInput) && _frameNum % 60 === 0) {
      _syncLog(
        `local input suppressed during emulator resume f=${_frameNum} ` +
          `ejsPaused=${suppressEjsPausedInput} guard=${suppressResumeGuardInput} lifecycle=${_lifecycleResyncPending}`,
      );
    }
    // A joiner on the scheduled rule holds its own input neutral until the
    // roster that admits it + MASK_LEAD (KNCore.lateJoinInput.joinerHoldsOwnInput).
    const joinHoldsOwnInput = _joinHoldsOwnInputNow();
    if (_joinHold && !joinHoldsOwnInput) {
      _syncLog(`LATE-JOIN-HOLD ended at f=${_frameNum} (roster f=${_joinHold.rosterFrame})`);
      _joinHold = null;
    }
    const hadLocalInputForFrame = Object.prototype.hasOwnProperty.call(_localInputs, _frameNum);
    const inputSuppressed =
      menuStartBarrier.suppressInput ||
      suppressLateJoinBootstrapInput ||
      suppressEjsPausedInput ||
      suppressResumeGuardInput;
    if (inputSuppressed || joinHoldsOwnInput) {
      window.VirtualGamepad?.clearBufferedButtons();
      _trainingCapture?.pause();
    }
    let localInput = _localInputs[_frameNum];
    if (!hadLocalInputForFrame) {
      const input = _cloneInput(
        _deadbandStick(inputSuppressed ? KNShared.ZERO_INPUT : readLocalInput(!joinHoldsOwnInput)),
      );
      if (!inputSuppressed && !joinHoldsOwnInput) _trainingCapture?.authored(input);
      const delayedInput = _applyExtraInputDelay(input);
      localInput = joinHoldsOwnInput ? _cloneInput(KNShared.ZERO_INPUT) : delayedInput;
      _localInputs[_frameNum] = localInput;
      _auditRecordLocal(_frameNum, localInput);
      _checkpoint?.journal.witness(_playerSlot, _frameNum, _ownerTuple(localInput));
      if (!joinHoldsOwnInput && !inputSuppressed && _extraInputDelay === 0) {
        if (_rbTransport === 'reliable' && _useCRollback) _recordReconnectInput();
        _rememberAuthoredOwnerInput(_frameNum, localInput);
      }
    }
    const shouldSendRedundancy = _useCRollback && _rbTransport !== 'reliable';
    const nowSend = performance.now();
    const fastHistoryLimit = Math.min(KN_MAX_VISIBLE_ROLLBACK_DEPTH, RB_INPUT_HISTORY_MAX);
    if (_rbTransport === 'dual') {
      let fastTail = null;
      // Queue the newest input for every fast peer before any ordered
      // resend burst. The two channels still deliver independently.
      for (const peer of activePeers) {
        const fastDc = peer.rbDc;
        if (
          peer.synthetic === true ||
          !peer.rbDcUnreliable ||
          fastDc?.readyState !== 'open' ||
          fastDc.bufferedAmount > DC_BUFFER_THRESHOLD
        )
          continue;
        // A highest-frame ack can pass a hole. Repeat the recent rollback
        // window so the fast channel can repair it on its own.
        fastTail ??= _buildInputHistoryTail(-1, fastHistoryLimit);
        _sendFrameInput(peer, fastDc, localInput, peer.lastFrameFromPeer ?? -1, fastTail, nowSend);
      }
    }
    let minPeerAck = _frameNum;
    if (shouldSendRedundancy) {
      for (const peer of activePeers) minPeerAck = Math.min(minPeerAck, peer.lastAckFromPeer ?? -1);
    }
    let redundantTail = null;
    for (const peer of activePeers) {
      if (peer.synthetic === true) continue;
      if (_resendAtSwitch[peer.slot]) _sendResendAtSwitch(peer);
      const inputDc =
        _effectivePeerTransport(peer) === 'unreliable' && peer.rbDcUnreliable && peer.rbDc?.readyState === 'open'
          ? peer.rbDc
          : peer.dc;
      if (inputDc && peer._knInputDc !== inputDc) {
        _syncLog(
          `INPUT-CHANNEL f=${_frameNum} slot=${peer.slot} label=${inputDc.label} id=${inputDc.id ?? -1} ` +
            `state=${inputDc.readyState} pc=${peer.pc?.connectionState ?? 'none'}`,
        );
        peer._knInputDc = inputDc;
      }
      const ackFrame = peer.lastFrameFromPeer ?? -1;
      const peerAck = peer.lastAckFromPeer ?? -1;
      const fastSend = peer.rbDc?._knInputSend;
      // A catching-up peer may still need input older than the fast tail.
      // Keep ordered history until the fast send covers that range.
      const sentFastHistory =
        _rbTransport === 'dual' &&
        peer.rbDcUnreliable &&
        peer.rbDc?.readyState === 'open' &&
        peer.rbDc.bufferedAmount <= DC_BUFFER_THRESHOLD &&
        fastSend?.frame === _frameNum &&
        fastSend.input === localInput &&
        nowSend - fastSend.at < INPUT_RESEND_EVERY_MS &&
        fastSend.historyCount >= fastHistoryLimit &&
        peerAck >= _frameNum - fastHistoryLimit - 1;
      const needsRedundancy = shouldSendRedundancy && !sentFastHistory && peerAck < _frameNum - 1;
      if (needsRedundancy && redundantTail === null) {
        redundantTail = _buildInputHistoryTail(minPeerAck, RB_INPUT_HISTORY_MAX);
      }
      _sendFrameInput(peer, inputDc, localInput, ackFrame, needsRedundancy ? redundantTail : null, nowSend);
    }

    // ── DC health monitor: detect stuck unreliable DC, fall back immediately ──
    // iOS Safari's SCTP bug affects ALL unordered streams on the association,
    // so DC rotation doesn't help — new streams die too. Instead, detect the
    // failure and switch to the reliable primary DC immediately. The
    // switch sends every input the peer has not acked again on the reliable
    // DC, ahead of the next tick's packet, which carries its own frame alone
    // (_switchInputsToReliable).
    if (_useCRollback && _rbTransport === 'unreliable') {
      const nowDc = performance.now();
      for (const [sid, peer] of Object.entries(_peers)) {
        if (_isPeerPendingLateJoin(sid, peer)) continue;
        if (_effectivePeerTransport(peer) !== 'unreliable') continue;
        if (!peer.rbDc || peer.rbDc.readyState !== 'open') continue;

        let shouldFallback = false;

        // Signal 1: bufferedAmount growth (local SCTP congestion)
        if (peer.rbDc.bufferedAmount > DC_BUFFER_THRESHOLD) {
          _dcBufferStaleStreak[sid] = (_dcBufferStaleStreak[sid] || 0) + 1;
          if (_dcBufferStaleStreak[sid] >= DC_BUFFER_STALE_FRAMES) {
            shouldFallback = true;
            _syncLog(`DC-FALLBACK reason=buffer sid=${sid} buffered=${peer.rbDc.bufferedAmount}`);
          }
        } else {
          _dcBufferStaleStreak[sid] = 0;
        }

        // Signal 2: ack staleness (remote silent drop)
        if (
          !shouldFallback &&
          peer.lastAckAdvanceTime &&
          nowDc - peer.lastAckAdvanceTime > DC_ACK_STALE_MS &&
          _frameNum > 60
        ) {
          shouldFallback = true;
          _syncLog(`DC-FALLBACK reason=ack-stale sid=${sid} staleMs=${(nowDc - peer.lastAckAdvanceTime).toFixed(0)}`);
        }

        if (shouldFallback) {
          // Reset ack tracking so peer isn't immediately marked phantom
          peer.lastAckAdvanceTime = nowDc;
          _switchPeerInputsToReliable(sid, peer, 'health');
        }
      }
    }

    _chk('post-input-send');

    if (_waitForLateJoinOriginalInput()) {
      _markTickReturn('skip:late-join-original-input');
      return;
    }

    const ownerGate = _ownerRepair ? _serviceOwnerRepair(window.EJS_emulator?.gameManager?.Module) : 'pass';
    if (ownerGate === 'hold') {
      _markTickReturn('skip:owner-proof');
      return;
    }
    // ── Pacing gate: skip frame advance but inputs were sent above ──────
    if (_skipFrameAdvance && ownerGate !== 'replay') {
      _markTickReturn(
        _runSubstate === RUN_AWAITING_RESYNC
          ? 'skip:awaiting-resync'
          : _runSubstate === RUN_RB_STALL
            ? 'skip:rb-stall'
            : _runSubstate === RUN_PACING
              ? 'skip:pacing'
              : 'skip:other',
      );
      return;
    }
    _chk('post-skip-gate');

    // Every frame runs on the C engine (specs/engine_start.qnt,
    // everyFrameRunsOnTheCEngine). A page that is waiting to arm returned
    // above (skip:rb-pending-init, with its deadline), and one whose arming
    // trapped has stopped, so this is not reached; if it were, holding would
    // be a stall with no deadline (I1), so it ends the match instead.
    if (!_useCRollback) {
      _markTickReturn('skip:not-armed');
      _handleCoreFatal('not-armed', new Error('a tick with the C engine neither armed nor waiting'));
      return;
    }

    // ── C-level rollback path ──────────────────────────────────────────
    // C manages: state ring buffer, input storage, prediction, misprediction detection
    // JS handles: all frame stepping (normal + replay) via writeInputToMemory + stepOneFrame
    if (_useCRollback) {
      try {
        _chk('cr:enter');
        const tickMod = window.EJS_emulator?.gameManager?.Module;
        if (!tickMod?._kn_pre_tick) {
          _stopAtStart('core', { missing: ['_kn_pre_tick'] });
          _markTickReturn('skip:no-pre-tick');
          return;
        }
        _chk('cr:have-tickmod');

        // ── Input stall ──────────────────────────────────────────────────
        // Rollback predicts missing remote input on every screen, menus
        // included, and stalls only when the local peer has run so far ahead
        // that a misprediction could no longer be rolled back (the prediction
        // window below).
        //
        // _bootDoneForSync gates the one boot state push a legacy savestate
        // start can still need; the emulator takes BOOT_GRACE_FRAMES to settle.
        const _bootRef = _rbInitFrame >= 0 ? _rbInitFrame : 0;
        const _bootDoneForSync = _frameNum - _bootRef > BOOT_GRACE_FRAMES;
        // Rollback runs from the first frame, menus included: nothing here
        // depends on which screen the game is showing.
        if (!_inGameplay) {
          _inGameplay = true;
          _syncLog(`C-ROLLBACK ticking from f=${_frameNum}`);
        }
        // Boot sync: legacy savestate startup can still need one host state push
        // after boot grace. kn-sync startup already loaded the host's authoritative
        // CPU/peripheral/RDRAM state at the manual start boundary; repeating that
        // push can rewind the guest after menus have begun and create an input stall.
        if (_bootDoneForSync && !window._knBootSyncDone) {
          window._knBootSyncDone = true;
          const continuedLiveHost = _takeLateJoinBootContinuation(tickMod);
          if (_syncEnabled && _playerSlot !== 0 && continuedLiveHost) {
            _syncLog('BOOT-SYNC skipped: verified live late-join handoff');
          } else if (_syncEnabled && _playerSlot !== 0 && _lockstepStartStateKind !== 'kn-sync') {
            const hostPeer = Object.values(_peers).find((p) => p.slot === 0);
            if (_resyncRequestInFlight) {
              // The request that is out brings a host state. Asked over, its
              // answer would be an older request's, dropped once this guest
              // is past it, while the host's rate limit may drop this one
              // (specs/resync_flow.qnt, guestAsksOnItsOwn).
              _syncLog(`BOOT-SYNC skipped at f=${_frameNum}: request ${_resyncRequestId} is out`);
            } else if (hostPeer?.dc?.readyState === 'open') {
              // A "now" request like the others: numbered, out and owed. Sent
              // bare, its answer came back with no number, which to this
              // guest is a state the host sent for its own reasons, applied
              // wherever it finds the guest: arriving after a newer request
              // it took the guest back 117 frames (specs/resync_flow.qnt,
              // EVERY_REQUEST_NUMBERED, bootAnswerAfterANewerRequestTest).
              // A target is left alone: a state held a few frames ahead
              // would otherwise be applied early.
              const bootRequestId = _beginResyncRequest();
              try {
                _sendResyncRequest(hostPeer.dc, bootRequestId, 'sync-request-full');
                _syncLog(
                  `BOOT-SYNC: guest requesting host state at f=${_frameNum} request=${bootRequestId} ` +
                    '(JIT boot divergence correction)',
                );
              } catch (e) {
                _resyncRequestInFlight = false;
                _syncLog(`BOOT-SYNC send failed: ${e}`);
              }
            }
          } else if (_syncEnabled && _playerSlot !== 0) {
            _syncLog(`BOOT-SYNC skipped: initial state already ${_lockstepStartStateKind}`);
          }
        }
        const rbApplyFrame = _frameNum - DELAY_FRAMES;
        // Tick timing: measure wall-clock between ticks for FPS diagnosis
        const _tickWallNow = performance.now();
        if (!window._knLastTickWall) window._knLastTickWall = _tickWallNow;
        if (!window._knTickDeltas) window._knTickDeltas = [];
        const _tickDelta = _tickWallNow - window._knLastTickWall;
        window._knLastTickWall = _tickWallNow;
        if (_tickDelta > 0 && _tickDelta < 200) window._knTickDeltas.push(_tickDelta);
        if (window._knTickDeltas.length > 120) window._knTickDeltas.splice(0, window._knTickDeltas.length - 120);
        if (
          _frameNum > 0 &&
          _frameNum % 300 === 0 &&
          window._knTickDeltas.length > 10 &&
          window._knLastTickPerfFrame !== _frameNum
        ) {
          window._knLastTickPerfFrame = _frameNum;
          const sorted = [...window._knTickDeltas].sort((a, b) => a - b);
          const median = sorted[Math.floor(sorted.length / 2)];
          const p95 = sorted[Math.floor(sorted.length * 0.95)];
          const avgFps = 1000 / (sorted.reduce((a, b) => a + b) / sorted.length);
          // Check input availability for peers
          const inputPeers = getInputPeers();
          let inputAvail = 'none';
          if (rbApplyFrame >= 0 && inputPeers.length > 0) {
            const avail = inputPeers.filter((p) => _remoteInputs[p.slot]?.[rbApplyFrame]).length;
            inputAvail = `${avail}/${inputPeers.length}`;
          }
          _syncLog(
            `TICK-PERF f=${_frameNum} fps=${avgFps.toFixed(1)} tickMs median=${median.toFixed(1)} p95=${p95.toFixed(1)} ` +
              `inputAvail=${inputAvail} ` +
              `droppedSlots=${_tickDroppedSlots}`,
          );
          // Also called from the JS lockstep path's `_frameNum % 300` block, which C-rollback ticks never reach.
          _logPacingSummary();
        }
        // The mesh health check, which the JS lockstep path below runs too:
        // a C tick returns before reaching it (specs/mesh_heal.qnt).
        _meshHealthTick();
        if (rbApplyFrame >= 0 && ownerGate !== 'replay') {
          // Stall only when too far ahead for rollback to help
          const rbInputPeers = _keptSlotStallPeers(getInputPeers());
          // Prediction window. A remote input X that turns out mispredicted
          // rewinds to frame X + delay (its first use). The C engine silently
          // skips (DEEP-MISPREDICT-SKIP = cross-peer desync) any rollback
          // deeper than KN_MAX_VISIBLE_ROLLBACK_DEPTH, so stall before any
          // unconfirmed input can get that old — GGPO's max-prediction-frames
          // rule. Inputs are fed to C at the start of the next tick, after F ran,
          // so a late X rewinds (F + 1) - (X + delay) frames; C accepts up
          // to cap. Running F is safe while every unconfirmed X >= F + 1 -
          // delay - cap, i.e. the oldest missing input is at least the edge
          // F - delay - cap + 1. Two ways an input is unconfirmed:
          //  - the peer's newest input is behind (adv = F - newest; the
          //    oldest missing is newest + 1): stall at adv >= delay + cap + 1;
          //  - a lost packet left a gap behind newer inputs: stall when the
          //    input at F - delay - cap is missing.
          // (This used min(delay + 10, 12) from when the C cap was 12; the
          // cap is now 7, so mispredictions 8+ deep were being skipped.)
          // Legacy mode keeps its own delay+4 sizing.
          const stallThreshold = _rbInputStallThreshold();
          if (_rbInputStallFrame !== rbApplyFrame) {
            _rbInputStallFrame = rbApplyFrame;
            if (_rbInputStallAt.size) _rbInputStallAt.clear();
          }
          let blocked = null;
          for (const p of rbInputPeers) {
            if (_peerPhantom[p.slot] || rbApplyFrame < _admissionInputFloor(p.slot)) {
              _rbInputStallAt.delete(p.slot);
              continue;
            }
            const peerFrame = _lastRemoteFramePerSlot[p.slot] ?? -1;
            const windowEdge = _frameNum - DELAY_FRAMES - KN_MAX_VISIBLE_ROLLBACK_DEPTH;
            // Apply frames before init - delay ran in lockstep on the legacy
            // path, which deletes each remote input once applied. They can
            // never be rolled back, so an absent entry there is not a gap.
            // Without this, a deferred init (Smash Remix, at MENU→GAMEPLAY)
            // stalls both peers for the full timeout on each of the first
            // delay+cap frames.
            // Nor is one from before the last resync: the state both pages
            // loaded already holds its effect, and after a resync that moved
            // the guest forward the input may never have been made.
            const gapAtEdge =
              RB_TRUE_ROLLBACK &&
              windowEdge !== _testRunPastEdgeFrame() &&
              windowEdge >= _inputFloor(p.slot) &&
              windowEdge < peerFrame &&
              !_remoteInputs[p.slot]?.[windowEdge];
            // A transport reset forgets how far ahead this peer is.
            // Do not let predictions run unbounded before its first input.
            let keptSlotWaitAt = _keptSlotFirstInputAt.get(p.slot);
            const firstWait =
              (keptSlotWaitAt !== undefined || !_remoteInputs[p.slot]?.[rbApplyFrame]) &&
              rbApplyFrame >= _inputFloor(p.slot) &&
              _awaitingFirstInput(p.slot);
            if (gapAtEdge || firstWait || !_remoteInputs[p.slot]?.[rbApplyFrame]) {
              // Input missing — check how far ahead we are
              const adv = peerFrame >= 0 ? _frameNum - peerFrame : 0;
              if (gapAtEdge || firstWait || adv >= stallThreshold) {
                const nowRbInputStall = performance.now();
                if (firstWait && keptSlotWaitAt === null) {
                  keptSlotWaitAt = nowRbInputStall;
                  _keptSlotFirstInputAt.set(p.slot, keptSlotWaitAt);
                }
                const startedAt =
                  (firstWait ? keptSlotWaitAt : undefined) ?? _rbInputStallAt.get(p.slot) ?? nowRbInputStall;
                _rbInputStallAt.set(p.slot, startedAt);
                const stalledMs = nowRbInputStall - startedAt;
                if (stalledMs >= MAX_STALL_MS + RESEND_TIMEOUT_MS) {
                  markPeerPhantomForStallTimeout(
                    p.slot,
                    'rb-input-stall-timeout',
                    `stalledMs=${Math.round(stalledMs)} apply=${rbApplyFrame} adv=${adv}`,
                  );
                  _syncLog(
                    `RB-INPUT-STALL-TIMEOUT f=${_frameNum} apply=${rbApplyFrame} slot=${p.slot} ` +
                      `adv=${adv} stalledMs=${Math.round(stalledMs)} — force-releasing rollback input stall`,
                  );
                  _rbInputStallAt.delete(p.slot);
                  continue;
                }
                // Each peer's budget expires independently, even when an
                // earlier peer is the one currently blocking this frame.
                _askForMissingInputs(p, rbApplyFrame, windowEdge);
                blocked ??= { slot: p.slot, adv, stalledMs, firstWait, gapAtEdge };
                continue;
              }
              // Within rollback budget — let C engine predict through it
            }
            if (_rbInputStallAt.size) _rbInputStallAt.delete(p.slot);
          }
          if (blocked) {
            const { slot, adv, stalledMs, firstWait, gapAtEdge } = blocked;
            if (!_rbStallLogged || _frameNum - _rbStallLogged >= 60) {
              _syncLog(
                `RB-INPUT-STALL f=${_frameNum} apply=${rbApplyFrame} slot=${slot} ` +
                  `adv=${adv} stalledMs=${Math.round(stalledMs)} — stalling ` +
                  (firstWait ? '(first input since the transport reset)' : '(rollback budget exhausted)'),
              );
              _rbStallLogged = _frameNum;
            }
            _pushTickProfile({ f: _frameNum, path: 'stall', total: 0, gap: gapAtEdge ? 1 : 0, adv });
            _markTickReturn('skip:rb-input-stall');
            return;
          }
          if (_rbInputStallAt.size) _rbInputStallAt.clear();
          _checkPredictedKnown(rbInputPeers, rbApplyFrame);
        }

        if (ownerGate !== 'replay' && _delayRetunePending && !(tickMod._kn_get_replay_depth?.() > 0)) _recomputeDelay();

        // ── Drain queued remote inputs into C engine ──────────────────────
        _drainPendingCInputs(tickMod, _catchUpTo < 0 ? _trainingCapture : null);

        // A catch-up from a state behind this guest goes on: its next slice
        // is this tick's work (_startCatchUp).
        if (_catchUpTo >= 0) {
          const catchUpFrom = _frameNum;
          _catchUpSlice(tickMod);
          _markTickReturn('catch-up');
          // Old frames run again: the 60 Hz slot is not spent on them, as on
          // a rollback replay. A slice that ran none, waiting for a player's
          // input (CATCH_UP_HOLE_WAIT_MS), spends it: the pump looks again
          // at the next slot instead of calling the slice back to back for
          // its whole replay budget, every pump, until the input comes.
          if (_frameNum > catchUpFrom) _tickReplayOnly = true;
          return;
        }

        // ── LOCKSTEP: a frame runs only with every player's input ──────────
        // Lockstep mode (and the demo's paused predictions): nothing is
        // predicted, so a missing input is waited for. The wait asks again
        // and then drops the player at its deadline (web/src/lockstep-wait.ts,
        // specs/tick_deadlines.qnt): one lost input must not hold the match
        // for ever. A replay already queued runs (non-clearing peek: the
        // clearing one would swallow it before kn_pre_tick consumes it).
        if (_predictionsPaused) {
          const pendingReplay = (tickMod._kn_peek_pending_rollback?.() ?? -1) >= 0;
          const applyFrame = _frameNum - DELAY_FRAMES;
          // applyFrame < 0: no remote input exists for this frame yet (the C
          // engine's own `apply_frame >= 0` guard, kn_rollback.c).
          if (!pendingReplay && applyFrame >= 0) {
            // Every player in the match, as the rollback input stall counts
            // them: one whose channel closed is still waited for (and dropped
            // at the deadline), never predicted. An input from before the last
            // resync is not waited for: the state loaded holds its effect
            // (specs/resync_inputs.qnt, noWaitForAnInputThatCannotArrive).
            const lockstepPeers = getInputPeers();
            const missingSlots = [];
            for (const p of lockstepPeers) {
              if (p.slot === _playerSlot) continue;
              if (_peerPhantom[p.slot]) continue;
              if (applyFrame < _inputFloor(p.slot)) continue;
              if (_remoteInputs[p.slot]?.[applyFrame] === undefined) missingSlots.push(p.slot);
            }
            if (missingSlots.length === 0) {
              _lockstepWaitFrame = -1;
              if (_lockstepWaitAt.size) _lockstepWaitAt.clear();
            } else {
              if (_lockstepWaitFrame !== applyFrame) {
                _lockstepWaitFrame = applyFrame;
                if (_lockstepWaitAt.size) _lockstepWaitAt.clear();
              } else {
                for (const slot of _lockstepWaitAt.keys()) {
                  if (!missingSlots.includes(slot)) _lockstepWaitAt.delete(slot);
                }
              }
              const nowLockstep = performance.now();
              const waitingSlots = [];
              const resendSlots = [];
              let longestWait = 0;
              for (const slot of missingSlots) {
                const startedAt = _lockstepWaitAt.get(slot) ?? nowLockstep;
                const waitedMs = nowLockstep - startedAt;
                const step = window.KNCore.lockstepStep(1, waitedMs, MAX_STALL_MS, MAX_STALL_MS + RESEND_TIMEOUT_MS);
                if (step === 'drop') {
                  _lockstepWaitAt.delete(slot);
                  markPeerPhantomForStallTimeout(
                    slot,
                    'lockstep-wait-timeout',
                    `waitedMs=${Math.round(waitedMs)} apply=${applyFrame}`,
                  );
                  _syncLog(
                    `LOCKSTEP-WAIT-TIMEOUT f=${_frameNum} apply=${applyFrame} slot=${slot} waitedMs=${Math.round(waitedMs)}`,
                  );
                  continue;
                }
                _lockstepWaitAt.set(slot, startedAt);
                waitingSlots.push(slot);
                if (step === 'askAgain') resendSlots.push(slot);
                longestWait = Math.max(longestWait, waitedMs);
              }
              // Ask for holes immediately. Retry any input still missing at its first deadline.
              for (const p of lockstepPeers) {
                if (waitingSlots.includes(p.slot)) _askForMissingInputs(p, applyFrame, applyFrame);
              }
              if (resendSlots.length) {
                _requestStrictMenuResends(lockstepPeers, resendSlots, applyFrame, nowLockstep, 'lockstep');
              }
              if (waitingSlots.length) {
                if (nowLockstep - _lockstepWaitLastLogAt >= 1000) {
                  _lockstepWaitLastLogAt = nowLockstep;
                  _syncLog(
                    `LOCKSTEP-WAIT f=${_frameNum} apply=${applyFrame} slots=[${waitingSlots.join(',')}] ` +
                      `waitedMs=${Math.round(longestWait)}${resendSlots.length ? ' (asked again)' : ''}`,
                  );
                }
                if (_stallStart === 0) _stallStart = nowLockstep;
                _markTickReturn('skip:lockstep-wait');
                return;
              }
            }
          }
          _stallStart = 0;
        }

        // ── Pre-tick: save state, handle replay if catching up, store input, predict ──
        // Returns 1 if catching up (C did a replay frame via retro_run — skip normal step).
        // Returns 0 for normal tick (JS does writeInputToMemory + stepOneFrame).
        const _t0 = performance.now();
        if (!_rbVisualFreezeActive && (tickMod._kn_peek_pending_rollback?.() ?? -1) >= 0) {
          _captureRollbackVisualSnapshot();
        }
        // C currently throttles at frame_adv >= delay + 2. Bias the value so
        // the actual cap is frame_adv >= delay: once the fast peer has consumed
        // the whole input buffer, wait instead of creating a guaranteed rollback.
        // Demo mode forces -1 (no throttle) so the engine runs full speed and
        // predicts whenever inputs are missing — only the demo's synthetic peer
        // setup tolerates the unbounded prediction, real matches still throttle.
        const _frameAdvForC = _demoMode ? -1 : _frameAdvRaw + 2;
        // Hash-based paint suppression: if a rollback is about to fire
        // AND we haven't already captured for this rollback (multi-tick
        // replays peek as pending=-1 on continuation ticks even though
        // _finishCReplay hasn't run yet), capture the LIVE gameplay-hash
        // here. Last chance — pre_tick is about to overwrite live state
        // with the rewound ring slot. _finishCReplay compares to the new
        // live hash to decide whether the rollback was visually a no-op
        // and resets _rollbackPreHashFrame back to -1.
        const _rbPendingFrameNow = tickMod._kn_peek_pending_rollback?.() ?? -1;
        const _rbAboutToFire = _rbPendingFrameNow >= 0;
        if (_rbAboutToFire && _rollbackPreHashFrame < 0) {
          _rollbackPreHash = (tickMod._kn_live_gameplay_hash?.() ?? 0) >>> 0;
          _rollbackPreHashFrame = _frameNum;
        }
        const _frameBeforePreTick = _frameNum;
        // _kn_pre_tick stores the supplied local input under the C engine's
        // rb.frame. Host-authoritative deferred init can set rb.frame behind
        // the JS tick frame for one tick, so use the input captured for the C
        // frame when they differ.
        const cFrameBeforePreTick = tickMod._kn_get_frame?.() ?? _frameNum;
        _checkpoint?.sample(cFrameBeforePreTick);
        _sampleMatchSave(tickMod);
        const cFrameLocalInput = _localInputs[cFrameBeforePreTick];
        const preTickLocalInput = cFrameLocalInput || localInput;
        if (cFrameBeforePreTick !== _frameNum && window._knLastCInputAlignFrame !== _frameNum) {
          window._knLastCInputAlignFrame = _frameNum;
          _syncLog(
            `C-INPUT-ALIGN jsF=${_frameNum} cF=${cFrameBeforePreTick} ` +
              `using=${cFrameLocalInput ? 'c-frame' : 'js-current'} ` +
              `input=${_formatInputBrief(preTickLocalInput)}`,
          );
        }
        _chk('cr:pre-pretick');
        let catchingUp = tickMod._kn_pre_tick(
          preTickLocalInput.buttons,
          preTickLocalInput.lx,
          preTickLocalInput.ly,
          preTickLocalInput.cx,
          preTickLocalInput.cy,
          _frameAdvForC,
        );
        // A return of 3 is the C engine's pacing gate: it leaves before it
        // stores this page's own input for the frame, records what it applied
        // or saves the frame's state. With every peer a phantom there is
        // nobody to wait for and the frame is run all the same, so it must go
        // through the forward path: ask again with pacing off. Running it on
        // the 3 left the page's own input out of its engine for every frame it
        // ran alone; it applied nothing for itself while its peer, back after
        // a resync, applied what it had been sent (specs/resync_inputs.qnt).
        if (catchingUp === 3 && getInputPeers().every((p) => _peerPhantom[p.slot])) {
          if (window._knLastSoloPretickFrame === undefined) {
            _syncLog(`PACING-SOLO f=${_frameNum} — every peer is a phantom, running the frame with pacing off`);
          }
          window._knLastSoloPretickFrame = _frameNum;
          catchingUp = tickMod._kn_pre_tick(
            preTickLocalInput.buttons,
            preTickLocalInput.lx,
            preTickLocalInput.ly,
            preTickLocalInput.cx,
            preTickLocalInput.cy,
            -1,
          );
        }
        _chk('cr:post-pretick');
        _refreshRunnerAfterRollbackRestore(tickMod);
        _chk('cr:post-refresh-runner');
        // ── R3: Fatal stale-ring poll ────────────────────────────────────
        // If kn_feed_input just detected a misprediction for a frame
        // whose ring slot was overwritten, log FATAL-RING-STALE with full
        // diagnostic fields. Per §Core principle: dev throws, prod logs
        // and continues. No resync recovery.
        // See docs/netplay-invariants.md §R3.
        if (!_rbFatalBuf && tickMod._malloc) _rbFatalBuf = tickMod._malloc(12);
        if (tickMod._kn_get_fatal_stale && _rbFatalBuf) {
          const hit = tickMod._kn_get_fatal_stale(_rbFatalBuf, _rbFatalBuf + 4, _rbFatalBuf + 8);
          if (hit) {
            const heap = tickMod.HEAP32;
            const base = _rbFatalBuf >> 2;
            const staleF = heap[base];
            const staleIdx = heap[base + 1];
            const staleActual = heap[base + 2];
            _syncLog(
              `FATAL-RING-STALE f=${staleF} ring[${staleIdx}]=${staleActual} ` +
                `curF=${_frameNum} tick=${performance.now().toFixed(1)}`,
            );
            if (_diagnosticOptions.devBuild) {
              throw new Error(`FATAL-RING-STALE: ring[${staleIdx}]=${staleActual} but needed frame ${staleF}`);
            }
          }
        }
        const _tPreTick = performance.now();

        // Sync JS frame counter with C
        _frameNum = tickMod._kn_get_frame();
        KNState.frameNum = _frameNum;

        // Log replay start/done
        const replayDepth = tickMod._kn_get_replay_depth?.() ?? 0;
        // ── R5: pre-tick return-value invariant ─────────────────────────────
        // If C just set replay_depth > 0, kn_pre_tick MUST return 2 (replay
        // frame). Any other return value means the rollback branch ran but
        // the replay branch didn't — the emulator state is about to freeze
        // at the rollback target while the frame counter keeps advancing.
        // Per §Core principle: log-loud-and-continue. No resync recovery.
        // See docs/netplay-invariants.md §R5.
        if (replayDepth > 0 && catchingUp !== 2) {
          const rbFrame = tickMod._kn_get_frame?.() ?? -1;
          _syncLog(
            `RB-INVARIANT-FIXUP f=${_frameNum} replayDepth=${replayDepth} ` +
              `catchingUp=${catchingUp} rbFrame=${rbFrame} tick=${performance.now().toFixed(1)} — forcing replay step`,
          );
          catchingUp = 2;
        }
        if (replayDepth > 0 && catchingUp === 2 && !_rbReplayLogged) {
          const hudNow = performance.now();
          _hudRollbackEvents++;
          _hudEventTimestamps.push(hudNow);
          while (_hudEventTimestamps.length > 0 && hudNow - _hudEventTimestamps[0] > HUD_EVENT_WINDOW_MS) {
            _hudEventTimestamps.shift();
          }
          _hudRollbackDepthSamples.push(replayDepth);
          if (_hudRollbackDepthSamples.length > HUD_DEPTH_WINDOW) _hudRollbackDepthSamples.shift();
          _syncLog(`C-REPLAY start: depth=${replayDepth} took=${(_tPreTick - _t0).toFixed(1)}ms`);
          _showRollbackVisualFreeze(replayDepth);
          _setReplayRdpSkip(tickMod, true, `depth=${replayDepth}`);
          _setReplayFullHeadless(tickMod, true, `depth=${replayDepth}`);
          _setReplayAudioOutputSkip(tickMod, true, `depth=${replayDepth}`);
          _rbReplayLogged = true;
          // (preLiveHash already captured just before pre_tick above;
          // see the _rbAboutToFire / kn_live_gameplay_hash block.)
          // Reset paint-last-replay-frame counters at rollback start.
          // _replayOriginalDepth is the # of frames the replay needs to
          // execute; we'll flip headless OFF before the final one of
          // these so the canvas paints the corrected state at end of
          // that step instead of waiting for the next forward tick.
          _replayOriginalDepth = replayDepth;
          _replayStepsThisRollback = 0;
          _lastReplayRemaining = tickMod._kn_get_replay_remaining?.() ?? replayDepth;
          // Replay must execute the same RSP/audio task as the original forward
          // frame so rollback advances emulator-side audio state faithfully.
          // We mute at the JS playback boundary in the catchingUp===2 path
          // instead of skipping the task in WASM.
          //
          // Profiling override: ?replayAudioMode=N lets us measure whether
          // skipping RSP audio (mode 1: skip outright; mode 2: snapshot+restore
          // around the alist call) saves measurable per-step cost during replay.
          // Mode 0 (current default) is the only deterministic option; modes 1/2
          // are PROBE-ONLY and not safe for real netplay.
          const _replayAudioMode = (() => {
            try {
              const raw = _urlParams.get('replayAudioMode');
              if (raw === null) return 0;
              const n = parseInt(raw, 10);
              return Number.isFinite(n) && n >= 0 && n <= 2 ? n : 0;
            } catch (_) {
              return 0;
            }
          })();
          if (tickMod._kn_set_skip_rsp_audio) tickMod._kn_set_skip_rsp_audio(_replayAudioMode);
          _syncLog(
            `REPLAY-AUDIO-MUTE: RSP audio mode=${_replayAudioMode}; WebAudio feed muted for replay depth=${replayDepth}`,
          );
        }
        if (_rbReplayLogged && catchingUp !== 2) _finishCReplay(tickMod);

        if (catchingUp === 3) {
          _trainingCapture?.hold(_frameAdvForC);
          // Check if all peers are phantom — if so, ignore C-level throttle
          // to prevent permanent freeze when the only peer has disconnected.
          const allPhantom = getInputPeers().every((p) => _peerPhantom[p.slot]);
          if (allPhantom) {
            if (_runSubstate === RUN_PACING) {
              if (_runSubstate === RUN_PACING) _runSubstate = RUN_NORMAL;
              _pacingThrottleStartAt = 0;
              if (window._knLastCPhantomReleaseFrame !== _frameNum) {
                window._knLastCPhantomReleaseFrame = _frameNum;
                _syncLog(`PACING-THROTTLE released — all peers phantom (C-level override)`);
              }
            }
            // Not reached with every peer a phantom: the solo re-run right
            // after _kn_pre_tick took this frame through the forward path.
          } else {
            _pacingCapsFrames++;
            if (_runSubstate !== RUN_PACING) {
              _runSubstate = RUN_PACING;
              _pacingThrottleStartAt = performance.now();
              _pacingCapsCount++;
              _logPacing(
                `PACING-THROTTLE start fAdv=${_frameAdvRaw} smooth=${_frameAdvantage.toFixed(1)} delay=${DELAY_FRAMES} source=C`,
              );
            }
            _pushTickProfile({
              f: _frameNum,
              path: 'pacing',
              total: performance.now() - _t0,
              preTick: _tPreTick - _t0,
            });
            _pushRbProbe('pacing');
            _markTickReturn('skip:pacing-c');
            return;
          }
        }
        if (_runSubstate === RUN_PACING) {
          if (_runSubstate === RUN_PACING) _runSubstate = RUN_NORMAL;
          _pacingThrottleStartAt = 0;
          _logPacing(`PACING-THROTTLE end fAdv=${_frameAdvRaw} smooth=${_frameAdvantage.toFixed(1)} source=C`);
        }

        _chk(`cr:catching-up-${catchingUp}`);
        if (catchingUp === 2) {
          const burstStart = performance.now();
          let burstSteps = 0;
          let replayDone = false;
          // Read the current adaptive burst cap (set by the feedback
          // loop in _observeReplayTick — starts at 2, climbs only after
          // sustained safe ticks). budget gates the loop in case actual
          // step cost spikes mid-burst beyond what the median estimated.
          const burstCap = _adaptiveReplayBurst();
          const budgetMs = burstCap * Math.max(1.5, _stepCostMedianMs);
          _executionTiming?.replayLoopStart?.();
          while (catchingUp === 2) {
            // Paint-last-replay-frame: if THIS step will be the final one
            // of the entire replay, turn OFF headless so the emulator's
            // swap_buffer + video_cb run. The canvas paints the corrected
            // state at frame F immediately at end of this tick instead of
            // waiting for the next forward tick (~17 ms later). Cuts
            // perceived freeze duration without changing tick count.
            //
            // Step count is tracked in JS (_replayStepsThisRollback) —
            // _kn_get_replay_depth returns the ORIGINAL depth (constant),
            // not the remaining count, so we can't query it from C. We
            // only flip on the LAST replay frame; earlier frames stay
            // headless because painting them would expose the rewind +
            // intermediate-replay states (the "ghost" jolt the user saw
            // when full RDP was enabled during replay).
            //
            // Cascade-flash suppression: if a NEW pending_rollback is
            // already queued at the moment we'd flip headless OFF, this
            // rollback's "corrected" frame is about to be invalidated by
            // the next rollback's restore-and-replay anyway. Painting it
            // produces a visible twitch that gets immediately overwritten,
            // and the intermediate state often differs from both the
            // pre-cascade and post-cascade state in ways the eye notices.
            // Suppress the paint when a cascade is detected so the canvas
            // stays frozen on the last STABLE pre-cascade frame until the
            // entire cascade resolves; the next rollback's last-frame
            // paint does the only visible state update.
            const hasReplayRemaining = typeof tickMod._kn_get_replay_remaining === 'function';
            const cRemainingBefore = hasReplayRemaining ? tickMod._kn_get_replay_remaining() : -1;
            if (hasReplayRemaining && cRemainingBefore > _lastReplayRemaining) {
              // Preemption jumped remaining upward — reset step accounting to match C.
              _replayStepsThisRollback = 0;
              _replayOriginalDepth = tickMod._kn_get_replay_depth?.() ?? cRemainingBefore;
            }
            const isLastReplayStep = hasReplayRemaining
              ? cRemainingBefore === 1
              : _replayOriginalDepth > 0 && _replayStepsThisRollback + 1 >= _replayOriginalDepth;
            if (isLastReplayStep) {
              const cascadeQueued = (tickMod._kn_peek_pending_rollback?.() ?? -1) >= 0;
              if (RB_PAINT_LAST_REPLAY_FRAME && !cascadeQueued) {
                // Legacy fast-paint path (?paintLastReplayFrame=1).
                _setReplayFullHeadless(tickMod, false, 'last-replay-frame-paint');
              } else if (cascadeQueued) {
                _syncLog(
                  `CASCADE-PAINT-SUPPRESSED f=${_frameNum} step=${_replayStepsThisRollback + 1}/${_replayOriginalDepth} pendingNext=${tickMod._kn_peek_pending_rollback?.() ?? -1}`,
                );
              }
              // Default behaviour now: keep headless ON through the
              // last replay step. _finishCReplay below will flip it OFF
              // and the next browser composite will paint whatever's in
              // the GL buffer — the corrected state at frame N. The
              // resulting visible transition is one bigger jump
              // (predicted N -> next-frame N+1) instead of the legacy
              // double-tap (predicted N -> corrected N -> next N+1),
              // which the eye reads as motion rather than glitch.
            }
            const trainingReplayFrame = _frameNum;
            if (!_runCReplayFrame(tickMod)) {
              _trainingCapture?.pause();
              break;
            }
            _trainingCapture?.replay(trainingReplayFrame, _frameAdvForC);
            _replayStepsThisRollback++;
            burstSteps++;
            const replayRemaining = hasReplayRemaining
              ? tickMod._kn_get_replay_remaining()
              : (tickMod._kn_get_replay_depth?.() ?? 0);
            if (hasReplayRemaining) _lastReplayRemaining = replayRemaining;
            if (replayRemaining <= 0) {
              replayDone = true;
              break;
            }
            const burstMs = performance.now() - burstStart;
            if (burstSteps >= burstCap || burstMs >= budgetMs) break;
            catchingUp = _prepareCReplayFrame(tickMod, localInput, _frameAdvForC);
          }
          _executionTiming?.replayLoopFinish?.(burstSteps);
          // Feed the measurement-driven sizer with this tick's actual
          // wall-clock duration. Decides whether to keep, decrement,
          // or (after sustained safe operation) increment the cap for
          // the next rollback.
          _observeReplayTick(performance.now() - burstStart);
          const remainingAfterBurst =
            typeof tickMod._kn_get_replay_remaining === 'function'
              ? tickMod._kn_get_replay_remaining()
              : (tickMod._kn_get_replay_depth?.() ?? 0);
          if (replayDone || remainingAfterBurst <= 0) {
            _finishCReplay(tickMod);
            if (_ownerRepair) _serviceOwnerRepair(tickMod);
          }
          // Overlay
          if (_frameNum % 15 === 0) {
            const dbg = document.getElementById('np-debug');
            if (dbg) {
              dbg.style.display = '';
              const rb = tickMod._kn_get_rollback_count?.() ?? 0;
              const remaining =
                typeof tickMod._kn_get_replay_remaining === 'function'
                  ? tickMod._kn_get_replay_remaining()
                  : (tickMod._kn_get_replay_depth?.() ?? 0) > 0
                    ? Math.max(0, _replayOriginalDepth - _replayStepsThisRollback)
                    : 0;
              dbg.textContent = `F:${_frameNum} fps:${_fpsCurrent} slot:${_playerSlot} REPLAYING (${remaining} left) rb:${rb}`;
            }
          }
          _pushTickProfile({
            f: _frameNum,
            path: 'replay',
            total: performance.now() - _t0,
            preTick: _tPreTick - _t0,
            burstMs: performance.now() - burstStart,
            burstSteps,
          });
          _pushRbProbe('replay');
          _markTickReturn('replay-burst');
          _tickReplayOnly = true;
          return;
        }

        if (_ownerRepair) {
          // A native call which did not replay is never permission to step
          // while the incident still owns this boundary.
          _markTickReturn('skip:owner-proof-fence');
          return;
        }
        const applyFrame = _frameNum - DELAY_FRAMES;
        // Diagnostic: compare C ring input with JS _remoteInputs every 60 frames
        if (_frameNum % 60 === 0 && applyFrame >= 0) {
          for (let s = 0; s < rb_numPlayers; s++) {
            if (s === _playerSlot) continue;
            const cInp = _rbGetInput(tickMod, s, applyFrame);
            const jsInp = _remoteInputs[s]?.[applyFrame];
            if (jsInp && (cInp.buttons !== jsInp.buttons || cInp.lx !== jsInp.lx || cInp.ly !== jsInp.ly)) {
              _syncLog(
                `INPUT-DIFF f=${_frameNum} apply=${applyFrame} slot=${s} c=[${cInp.buttons},${cInp.lx},${cInp.ly}] js=[${jsInp.buttons},${jsInp.lx},${jsInp.ly}]`,
              );
            }
            if (!jsInp && cInp !== KNShared.ZERO_INPUT && cInp.buttons !== 0) {
              _syncLog(
                `INPUT-MISSING f=${_frameNum} apply=${applyFrame} slot=${s} cHas=true jsHas=false c=[${cInp.buttons},${cInp.lx},${cInp.ly}]`,
              );
            }
          }
        }
        const localApplied = _writeRingInputs(tickMod, applyFrame);
        if (_knDeepDiagnostics) {
          if (RB_TRUE_ROLLBACK) {
            let anyNonZero = !!(localApplied.buttons || localApplied.lx || localApplied.ly);
            if (applyFrame >= 0) {
              for (let s = 0; s < rb_numPlayers && !anyNonZero; s++) {
                if (s === _playerSlot) continue;
                const inp = _rbGetInput(tickMod, s, applyFrame);
                if (inp.buttons || inp.lx || inp.ly) anyNonZero = true;
              }
            }
            if (anyNonZero || _frameNum % 60 === 0) {
              let line = `NORMAL-INPUT-TR f=${_frameNum} apply=${applyFrame} L${_playerSlot}@${applyFrame}[${localApplied.buttons},${localApplied.lx},${localApplied.ly}]`;
              if (applyFrame >= 0) {
                for (let s = 0; s < rb_numPlayers; s++) {
                  if (s === _playerSlot) continue;
                  const inp = _rbGetInput(tickMod, s, applyFrame);
                  line += ` R${s}@${applyFrame}[${inp.buttons},${inp.lx},${inp.ly}]`;
                }
              }
              _syncLog(line);
            }
          } else if (applyFrame >= 0) {
            let anyNonZero = false;
            for (let s = 0; s < rb_numPlayers && !anyNonZero; s++) {
              const inp = _rbGetInput(tickMod, s, applyFrame);
              if (inp.buttons || inp.lx || inp.ly) anyNonZero = true;
            }
            if (anyNonZero || _frameNum % 60 === 0) {
              let line = `NORMAL-INPUT f=${applyFrame}`;
              for (let s = 0; s < rb_numPlayers; s++) {
                const inp = _rbGetInput(tickMod, s, applyFrame);
                line += ` s${s}[${inp.buttons},${inp.lx},${inp.ly}]`;
              }
              _syncLog(line);
            }
          }
        }

        if (tickMod._kn_reset_audio) {
          tickMod._kn_reset_audio();
          _resetAudioCallsSinceRb++;
        }
        _syncRNGSeed(tickMod, _frameNum);
        const _tStep0 = performance.now();
        _chk('cr:pre-step');
        _recordCheckpointStep(tickMod);
        if (!_runStepOneFrame('normal')) {
          _markTickReturn('skip:step-norun');
          return;
        }
        _chk('cr:post-step');
        // 2026-04-29 audio-diag: invariant check post-step. Counters tick
        // every time BUSY is set without AI_INT in queue. Cheap (one WASM call).
        _checkAiInvariant(tickMod, 3);
        _chk('cr:post-ai-invariant');
        const _tStep = performance.now();
        // Update the per-step cost sliding window used by the adaptive
        // replay-burst sizer. Only sampled from normal-path forward ticks
        // (skip the first 30 frames to avoid boot-time noise). The
        // replay path reads the median of this window via
        // _adaptiveReplayBurst() to size how many frames to fit per
        // replay tick — see RB_VSYNC_USABLE_MS.
        if (_frameNum > 30) {
          const stepDt = _tStep - _tStep0;
          if (stepDt > 0 && stepDt < 50) {
            _stepCostHistory.push(stepDt);
            if (_stepCostHistory.length > STEP_COST_WINDOW) _stepCostHistory.shift();
            _stepCostStatsDirty = true;
          }
        }
        if (!_rbVisualFreezeActive && _rbVisualFreezeEnabled && _frameNum % RB_VISUAL_SNAPSHOT_INTERVAL_FRAMES === 0) {
          _captureRollbackVisualSnapshot();
        }
        // Post-step RNG reseed: the game advances RNG during the frame a
        // different number of times on each peer (from interrupt timing
        // differences). Re-seeding AFTER the step ensures the stored RNG
        // value is identical for the next frame, regardless of within-frame
        // divergence. Without this, random character/stage selection picks
        // different results on iPhone↔iPhone.
        _syncRNGSeed(tickMod, _frameNum);
        feedAudio();

        _chk('cr:pre-post-tick');
        // ── Post-tick: advance C frame counter ──
        const newFrame = tickMod._kn_post_tick();
        _chk('cr:post-post-tick');
        if (newFrame === cFrameBeforePreTick + 1) {
          _trainingCapture?.advance(
            cFrameBeforePreTick,
            applyFrame,
            cFrameLocalInput,
            _frameAdvForC,
            tickMod._kn_get_rollback_count,
          );
        } else {
          _trainingCapture?.pause();
        }
        _frameNum = newFrame;
        KNState.frameNum = _frameNum;
        if (window.KNDesync) KNDesync.tick(_frameNum);
        const _tTotal = performance.now();
        _pushTickProfile(
          {
            f: _frameNum,
            path: 'normal',
            total: _tTotal - _t0,
            preTick: _tPreTick - _t0,
            preStep: _tStep0 - _tPreTick,
            step: _tStep - _tStep0,
            postStep: _tTotal - _tStep,
          },
          _tTotal,
        );
        _pushRbProbe('normal');
        _markTickReturn('advance');

        // Post-sync diagnostic burst: hash full state for 10 frames after boot sync
        if (_knDeepDiagnostics && window._knPostSyncDiagFrames > 0) {
          window._knPostSyncDiagFrames--;
          const gpH = (tickMod._kn_gameplay_hash?.(_frameNum - 1) ?? 0) >>> 0;
          const gameH = (tickMod._kn_game_state_hash?.(_frameNum - 1) ?? 0) >>> 0;
          const fullH = (tickMod._kn_full_state_hash?.(_frameNum - 1) ?? 0) >>> 0;
          const eqH = (tickMod._kn_eventqueue_hash?.() ?? 0) >>> 0;
          const hidH = (tickMod._kn_get_hidden_state_fingerprint?.() ?? 0) >>> 0;
          _syncLog(
            `POST-SYNC-DIAG f=${_frameNum} gp=0x${gpH.toString(16)} game=0x${gameH.toString(16)} ` +
              `full=0x${fullH.toString(16)} eq=0x${eqH.toString(16)} hid=0x${hidH.toString(16)}`,
          );
        }

        // ── P4: silent-desync detection (LOG-ONLY) ──
        // kn_feed_input (drained at tick boundary above) increments
        // failed_rollbacks when a misprediction targets a frame outside the
        // rollback ring (too old OR state overwritten). This
        // is a silent desync: the correction can't be applied. We log so the
        // session record captures it, but we deliberately do NOT trigger a
        // mid-game resync — snaps feel worse than gradual divergence and break
        // the player's muscle memory. Fix the determinism gap, not the symptom.
        if (tickMod._kn_get_failed_rollbacks) {
          const nowFailed = tickMod._kn_get_failed_rollbacks();
          if (nowFailed > _rbLastFailedRollbacks) {
            _trainingCapture?.pause();
            const delta = nowFailed - _rbLastFailedRollbacks;
            _rbLastFailedRollbacks = nowFailed;
            _syncLog(`FAILED-ROLLBACK detected: +${delta} total=${nowFailed} (log-only, no resync)`);
          }
        }

        // ── Periodic input ack logging — track confirmed frame ──
        if (_frameNum % 60 === 0) {
          let minAckFromPeer = Infinity;
          let minRecvFromPeer = Infinity;
          const peerInfo = [];
          for (const p of getActivePeers()) {
            if (p.slot === null || p.slot === undefined) continue;
            const ack = p.lastAckFromPeer ?? -1;
            const recv = p.lastFrameFromPeer ?? -1;
            if (ack < minAckFromPeer) minAckFromPeer = ack;
            if (recv < minRecvFromPeer) minRecvFromPeer = recv;
            peerInfo.push(`s${p.slot}[ack=${ack},recv=${recv}]`);
          }
          const confirmed = Math.min(minAckFromPeer, minRecvFromPeer);
          const lag = _frameNum - confirmed;
          if (peerInfo.length > 0) {
            _syncLog(`INPUT-ACK f=${_frameNum} confirmed=${confirmed} lag=${lag} ${peerInfo.join(' ')}`);
          }
        }

        // ── Freeze detection (delegated to kn-diagnostics.js) ──────────
        _diag.checkFreeze(localInput);

        // ── Bisect-on-mismatch: when a divergence is detected, file and send
        // the RB-CHECK hash (and, deep, the region snapshot) of every frame
        // for the next N frames instead of every 300th, so the next
        // divergence is found to the frame. The filing itself is the RB-CHECK
        // block below (cadence 1 while this is on); it still files only
        // frames one rollback window back, which can no longer be replayed.
        const bisectThisFrame =
          _knDeepDiagnostics &&
          _rbBisectActive &&
          _rbBisectFramesRemaining > 0 &&
          _frameNum % 300 !== 0 &&
          _isRbCheckGameplayPhase();
        if (bisectThisFrame) {
          _rbBisectFramesRemaining--;
          if (_rbBisectFramesRemaining === 0) {
            _rbBisectActive = false;
            _syncLog(`RB-BISECT done at f=${_frameNum}`);
          }
        }

        // ── Post-rollback hashes: the tick after a replay completes, log this
        // page's hashes of the frame just run (RB-POST-RB; with C-REPLAY done,
        // tools/analyze_match.py checks that the restoration kept the ring
        // and the live state together). Local only: the frame can still be
        // rolled back, so a peer's hash of it could legitimately differ. It
        // reaches RB-CHECK one rollback window later, like every frame.
        if (_rbPendingPostRollbackHash && !_isRbCheckGameplayPhase()) {
          _rbPendingPostRollbackHash = false;
        }
        if (_rbPendingPostRollbackHash) {
          _rbPendingPostRollbackHash = false;
          const hashFrame = _frameNum - 1;
          const gpHash = tickMod._kn_gameplay_hash?.(hashFrame) ?? 0;
          const gameHash = _knDeepDiagnostics ? (tickMod._kn_game_state_hash?.(hashFrame) ?? 0) : 0;
          const fullHash = _knDeepDiagnostics ? (tickMod._kn_full_state_hash?.(hashFrame) ?? 0) : 0;
          const hiddenFp = _knDeepDiagnostics ? (tickMod._kn_get_hidden_state_fingerprint?.() ?? 0) : 0;
          const sfState = _knDeepDiagnostics ? (tickMod._kn_get_softfloat_state?.() ?? 0) : 0;
          const taintedCount = _knDeepDiagnostics ? (tickMod._kn_get_tainted_block_count?.() ?? 0) : 0;
          if (gpHash !== 0) {
            _syncLog(
              `RB-POST-RB f=${hashFrame} gp=0x${gpHash.toString(16)} game=0x${gameHash.toString(16)} full=0x${fullHash.toString(16)} hidden=0x${hiddenFp.toString(16)} sf=0x${sfState.toString(16)} taint=${taintedCount} (local, not compared)`,
            );
          }
        }

        // ── Periodic logging with timing ──
        // Tighter interval during menus (30 frames) to catch CSS/stage-select
        // divergence before it compounds. 300 frames during gameplay.
        const _hashInterval = _inGameplay ? 300 : _isLocalDev ? 30 : 60;
        if (_frameNum % _hashInterval === 0) {
          const rbCount = tickMod._kn_get_rollback_count?.() ?? 0;
          const predCount = tickMod._kn_get_prediction_count?.() ?? 0;
          const correctCount = tickMod._kn_get_correct_predictions?.() ?? 0;
          const maxD = tickMod._kn_get_max_depth?.() ?? 0;
          // The NEWEST frame's hashes (hashF), for the log only: that frame
          // may have run on a predicted input and may still be rolled back,
          // so two healthy peers can log different values for it here.
          // RB-CHECK compares the frame one rollback window back instead
          // (the RB-CHECK block below). gameplay_hash hashes ONLY
          // game-relevant RDRAM addresses (damage, stocks, timer, RNG seeds).
          const hashFrame = _frameNum - 1;
          const gpHash = tickMod._kn_gameplay_hash?.(hashFrame) ?? 0;
          const gameHash = _knDeepDiagnostics ? (tickMod._kn_game_state_hash?.(hashFrame) ?? 0) : 0;
          const fullHash = _knDeepDiagnostics ? (tickMod._kn_full_state_hash?.(hashFrame) ?? 0) : 0;
          const taintedCount = _knDeepDiagnostics ? (tickMod._kn_get_tainted_block_count?.() ?? 0) : 0;
          const hiddenFp = _knDeepDiagnostics ? (tickMod._kn_get_hidden_state_fingerprint?.() ?? 0) : 0;
          const sfState = _knDeepDiagnostics ? (tickMod._kn_get_softfloat_state?.() ?? 0) : 0;
          _syncLog(
            `C-PERF f=${_frameNum} preTick=${(_tPreTick - _t0).toFixed(1)}ms step=${(_tStep - _tStep0).toFixed(1)}ms total=${(_tTotal - _t0).toFixed(1)}ms | rb=${rbCount} pred=${predCount} correct=${correctCount} maxD=${maxD} hashF=${hashFrame} gp=0x${gpHash.toString(16)} game=0x${gameHash.toString(16)} full=0x${fullHash.toString(16)} taint=${taintedCount} hidden=0x${hiddenFp.toString(16)} sf=0x${sfState.toString(16)} eq=0x${(tickMod._kn_eventqueue_hash?.() >>> 0).toString(16)} serSkip=${tickMod._kn_get_serialize_skip_count?.() ?? '?'}`,
          );
          // Block-level diagnostic: hash every 64 KB of RDRAM (128 blocks) and
          // dump the taint bitmap. Share with peer so that when RB-CHECK misses
          // we can pinpoint which untainted block is diverging and map it back
          // to the subsystem that owns that address. The export reads LIVE
          // RDRAM, which after the post-tick is the state frame _frameNum
          // starts from: the state the ring will hold for _frameNum, taken
          // before it is final. Keyed by that frame, which is on the cadence,
          // so a MISMATCH on it a rollback window later (RB-DIFF) diffs the
          // two peers' snapshots of it.
          if (_knDeepDiagnostics && tickMod._kn_rdram_block_hashes && tickMod._kn_get_taint_blocks && tickMod._malloc) {
            if (!_rbHashBufPtr) _rbHashBufPtr = tickMod._malloc(RDRAM_TAINT_BLOCKS * 4);
            if (!_rbTaintBufPtr) _rbTaintBufPtr = tickMod._malloc(RDRAM_TAINT_BLOCKS);
            if (_rbHashBufPtr && _rbTaintBufPtr) {
              tickMod._kn_rdram_block_hashes(_rbHashBufPtr, RDRAM_TAINT_BLOCKS);
              tickMod._kn_get_taint_blocks(_rbTaintBufPtr, RDRAM_TAINT_BLOCKS);
              const blocks = new Uint32Array(tickMod.HEAPU8.buffer, _rbHashBufPtr, RDRAM_TAINT_BLOCKS);
              const taint = new Uint8Array(tickMod.HEAPU8.buffer, _rbTaintBufPtr, RDRAM_TAINT_BLOCKS);
              // Snapshot — use Array.from so later mutation of HEAPU8 can't
              // corrupt what we stored for comparison against the peer.
              const blocksSnap = Array.from(blocks);
              const taintSnap = Array.from(taint);
              // Compact hex representation (8 chars per block → 1024 chars total)
              const blocksHex = blocksSnap.map((h) => h.toString(16).padStart(8, '0')).join('');
              const taintHex = taintSnap.map((t) => (t ? '1' : '0')).join('');
              // Taint bitmap is 128 chars — tiny. Full block hashes are
              // 1024 chars per line; we keep them out of the steady-state log
              // and only dump via RB-BYTES on actual mismatch.
              _syncLog(`C-BLOCKS f=${_frameNum} taint=${taintHex} (live, not final)`);
              // Cache our own snapshot keyed by its frame so RB-DIFF can
              // compare frame-exactly against the peer's snapshot instead of
              // re-sampling live RDRAM (which would be frames ahead by then).
              window._rbLocalBlocks[_frameNum] = blocksSnap;
              window._rbLocalTaint[_frameNum] = taintSnap;
              // Broadcast block hashes to peer for per-block divergence diff
              for (const p of getActivePeers()) {
                if (p.dc?.readyState === 'open') {
                  try {
                    p.dc.send(`rb-blocks:${_frameNum}:${blocksHex}`);
                  } catch (_) {}
                }
              }
            }
          }
        }

        // ── RB-CHECK: file and send the gameplay hash of the frame one
        // rollback window behind the newest (web/src/rb-check.ts,
        // specs/rb_check.qnt). The engine never replays further back than
        // _rbRollbackMax (the window KNDesync.setConfirmWindow gets too), so
        // the ring's hash of that frame is final now, and the value filed is
        // the one compared: a peer's value for the frame is compared with it
        // whenever the second of the two arrives. The ring holds the window
        // + 1 newest frames, so the frame is still in it at this tick; a
        // frame before a resync's or late join's state is not, hashes to 0
        // and is not filed. Frames on the cadence; every frame during bisect.
        const rbCheckFrame = window.KNCore.digestFrame(_frameNum, _rbRollbackMax, bisectThisFrame ? 1 : _hashInterval);
        if (rbCheckFrame >= 0 && _isRbCheckGameplayPhase()) {
          const gp = (tickMod._kn_gameplay_hash?.(rbCheckFrame) ?? 0) >>> 0;
          if (gp !== 0) {
            const game = _knDeepDiagnostics ? (tickMod._kn_game_state_hash?.(rbCheckFrame) ?? 0) >>> 0 : 0;
            _trainingCapture?.file(rbCheckFrame);
            _rbCheckOutcomes.push(..._rbChecks().fileLocal(rbCheckFrame, { gp, game }));
            for (const p of getActivePeers()) {
              if (p.dc?.readyState === 'open') {
                try {
                  p.dc.send(`rb-final:${rbCheckFrame}:${gp}:${game}`);
                } catch (_) {}
              }
            }
            // Per-region savestate hashes of the same frame (deep), from the
            // ring, so a MISMATCH on it can diff them against the peer's
            // (RB-REGION-DIFF). 256 regions of ~34 KB: ~7 cover the post-RDRAM
            // section (CPU/cp0/cp1/event queue/fb), so a mismatch pinpoints
            // the subsystem.
            const NUM_REGIONS = 256;
            if (_knDeepDiagnostics && !_rbRegionsBufPtr && tickMod._malloc) {
              _rbRegionsBufPtr = tickMod._malloc(NUM_REGIONS * 4);
            }
            if (_knDeepDiagnostics && _rbRegionsBufPtr && tickMod._kn_state_region_hashes_frame) {
              const ok = tickMod._kn_state_region_hashes_frame(rbCheckFrame, _rbRegionsBufPtr, NUM_REGIONS);
              if (ok > 0) {
                const regions = new Uint32Array(tickMod.HEAPU8.buffer, _rbRegionsBufPtr, NUM_REGIONS);
                const regionsHex = Array.from(regions)
                  .map((h) => h.toString(16))
                  .join(',');
                if (!bisectThisFrame) _syncLog(`C-REGIONS f=${rbCheckFrame} ${regionsHex}`);
                if (!window._rbLocalRegions) window._rbLocalRegions = {};
                window._rbLocalRegions[rbCheckFrame] = regionsHex;
                // Trim old snapshots — keep only the last ~16 frames to bound memory
                const keys = Object.keys(window._rbLocalRegions)
                  .map(Number)
                  .sort((a, b) => a - b);
                if (keys.length > 16) {
                  for (const k of keys.slice(0, keys.length - 16)) {
                    delete window._rbLocalRegions[k];
                  }
                }
                for (const p of getActivePeers()) {
                  if (p.dc?.readyState === 'open') {
                    try {
                      p.dc.send(`rb-regions:${rbCheckFrame}:${regionsHex}`);
                    } catch (_) {}
                  }
                }
              }
            }
          }
        }
        _rbCheckOutcomes.push(..._rbChecks().expire(_frameNum));

        // Log what the book decided since the last tick: a comparison when
        // the second value of a pair was filed, an UNCOMPARED value whose
        // counterpart did not come within RB_CHECK_HISTORY_FRAMES.
        if (_rbCheckOutcomes.length > 0) {
          const rbCheckDecided = _rbCheckOutcomes;
          _rbCheckOutcomes = [];
          for (const outcome of rbCheckDecided) {
            _trainingCapture?.compare(outcome, _frameNum);
            const f = outcome.frame;
            const fStr = String(f);
            if (outcome.kind === 'uncompared') {
              _syncLog(
                `RB-CHECK f=${f} UNCOMPARED slot=${outcome.slot} missing=${outcome.missing} hash=0x${outcome.value.gp.toString(16)}`,
              );
              continue;
            }
            {
              const peerHash = outcome.peer.gp;
              const localHash = outcome.local.gp;
              if (localHash === peerHash) {
                // Gameplay hash matches — also check game_state_hash for
                // broader divergence (player positions, animation, objects).
                // Both were filed with the gameplay hash, for the same frame.
                {
                  const peerGameHash = outcome.peer.game;
                  const localGameHash = outcome.local.game;
                  if (localGameHash !== 0 && peerGameHash !== 0 && localGameHash !== peerGameHash) {
                    // Throttle STATE-DRIFT logging: first + every 300 frames on prod
                    if (!window._stateDriftCount) window._stateDriftCount = 0;
                    window._stateDriftCount++;
                    const shouldLog = _isLocalDev || window._stateDriftCount <= 3 || window._stateDriftCount % 10 === 0;
                    if (shouldLog) {
                      _syncLog(
                        `RB-STATE-DRIFT f=${f} slot=${outcome.slot} gp=MATCH game=DIFFER peer=0x${peerGameHash.toString(16)} local=0x${localGameHash.toString(16)} — non-gameplay RDRAM diverged (#${window._stateDriftCount})`,
                      );
                    }
                    // Fire GP-DUMP for context (first 3 + every 10th)
                    if (shouldLog && _rdramBase) {
                      const m = window.EJS_emulator?.gameManager?.Module;
                      if (m?.HEAPU32) {
                        const r32 = (off) => m.HEAPU32[(_rdramBase + (off & ~3)) >> 2];
                        const r8 = (off) => m.HEAPU8[_rdramBase + off];
                        const vals = [
                          `scr=${r32(0xa4ad0).toString(16)}`,
                          `gs=${r32(0xa4d18).toString(16)}`,
                          `stk=${r8(0xa4d53)},${r8(0xa4dc7)},${r8(0xa4e3b)},${r8(0xa4eaf)}`,
                          `dmg=${r32(0x130db0).toString(16)},${r32(0x131900).toString(16)}`,
                          `rng=${r32(KN_RNG_SEED_RDRAM).toString(16)},${r32(KN_RNG_ALT_SEED_RDRAM).toString(16)}`,
                        ];
                        _syncLog(`GP-DRIFT f=${f} ${vals.join(' ')}`);
                        // CSS player struct state for menu desync diagnosis
                        const cssVals = [
                          `p1_css:cid=${r32(0x13bad0).toString(16)},cur=${r32(0x13badc).toString(16)},sel=${r32(0x13bae0).toString(16)},rec=${r32(0x13bae4).toString(16)},s7c=${r32(0x13bb04).toString(16)},tok=${r32(0x13bb08).toString(16)},pan=${r32(0x13bb0c).toString(16)},sf2=${r32(0x13bb10).toString(16)}`,
                          `p2_css:cid=${r32(0x13bb8c).toString(16)},cur=${r32(0x13bb98).toString(16)},sel=${r32(0x13bb9c).toString(16)},rec=${r32(0x13bba0).toString(16)},s7c=${r32(0x13bbc0).toString(16)},tok=${r32(0x13bbc4).toString(16)},pan=${r32(0x13bbc8).toString(16)},sf2=${r32(0x13bbcc).toString(16)}`,
                          `p3_css:cid=${r32(0x13bc48).toString(16)},cur=${r32(0x13bc54).toString(16)},sel=${r32(0x13bc58).toString(16)},rec=${r32(0x13bc5c).toString(16)},s7c=${r32(0x13bc7c).toString(16)},tok=${r32(0x13bc80).toString(16)},pan=${r32(0x13bc84).toString(16)},sf2=${r32(0x13bc88).toString(16)}`,
                          `p4_css:cid=${r32(0x13bd04).toString(16)},cur=${r32(0x13bd10).toString(16)},sel=${r32(0x13bd14).toString(16)},rec=${r32(0x13bd18).toString(16)},s7c=${r32(0x13bd38).toString(16)},tok=${r32(0x13bd3c).toString(16)},pan=${r32(0x13bd40).toString(16)},sf2=${r32(0x13bd44).toString(16)}`,
                          `fc=${r32(0x3cb30).toString(16)}`,
                          `sfc=${r32(0x3b6e4).toString(16)}`,
                        ];
                        if (!window._knLastGpCssFrame || f - window._knLastGpCssFrame >= 60) {
                          window._knLastGpCssFrame = f;
                          _syncLog(`GP-CSS f=${f} ${cssVals.join(' ')}`);
                        }
                      }
                    }
                    // Arm bisect mode on STATE-DRIFT so the byte-level
                    // pipeline (REGION-DIFF, SUBHASH-DIFF, REGION-BYTES)
                    // fires for the next 30 frames. Same pipeline as
                    // gameplay_hash MISMATCH but triggered by game_state_hash.
                    if (_knDeepDiagnostics && !_rbBisectActive && _rbBisectCount < RB_BISECT_MAX_PER_MATCH) {
                      _rbBisectActive = true;
                      _rbBisectFramesRemaining = 30;
                      _rbBisectCount++;
                      _syncLog(`RB-BISECT armed for ${_rbBisectFramesRemaining} frames after STATE-DRIFT at f=${f}`);
                    }
                  } else {
                    _syncLog(`RB-CHECK f=${f} MATCH hash=0x${peerHash.toString(16)} game=MATCH`);
                  }
                }
                // Track last-known-good frame so post-mortem analysis can
                // bound the divergence window without scanning the whole log.
                if (f > _rbLastGoodFrame) _rbLastGoodFrame = f;
                _rbBisectActive = false;
                _rbBisectFramesRemaining = 0;
              } else {
                _syncLog(
                  `RB-CHECK f=${f} MISMATCH peer=0x${peerHash.toString(16)} local=0x${localHash.toString(16)} lastGood=${_rbLastGoodFrame} slot=${outcome.slot}`,
                );
                // Dump actual gameplay address values on first mismatch so we
                // can see exactly which byte diverges. Read live RDRAM directly:
                // the newest frame's state, a rollback window past f.
                if (_rdramBase) {
                  const m = window.EJS_emulator?.gameManager?.Module;
                  if (m?.HEAPU32) {
                    const r32 = (off) => m.HEAPU32[(_rdramBase + (off & ~3)) >> 2];
                    const r8 = (off) => m.HEAPU8[_rdramBase + off];
                    const vals = [
                      `scr=${r32(0xa4ad0).toString(16)}`,
                      `gs=${r32(0xa4d18).toString(16)}`,
                      `vs=${r32(0xa4d08).toString(16)},${r32(0xa4d0c).toString(16)},${r32(0xa4d10).toString(16)},${r32(0xa4d14).toString(16)},${r32(0xa4d18).toString(16)},${r32(0xa4d1c).toString(16)},${r32(0xa4d20).toString(16)}`,
                      `stk=${r8(0xa4d53)},${r8(0xa4dc7)},${r8(0xa4e3b)},${r8(0xa4eaf)}`,
                      `chr=${r32(0x130d8c).toString(16)},${r32(0x1318dc).toString(16)},${r32(0x13242c).toString(16)},${r32(0x132f7c).toString(16)}`,
                      `dmg=${r32(0x130db0).toString(16)},${r32(0x131900).toString(16)},${r32(0x132450).toString(16)},${r32(0x132fa0).toString(16)}`,
                      `rng=${r32(KN_RNG_SEED_RDRAM).toString(16)},${r32(KN_RNG_ALT_SEED_RDRAM).toString(16)}`,
                    ];
                    _syncLog(`GP-DUMP f=${f} ${vals.join(' ')}`);
                    // CSS player struct state (VS mode, 0x8013BA88 base, 0xBC stride)
                    // char_id(+0x48) cursor_state(+0x54) selected(+0x58) held_token(+0x80)
                    const cssVals = [
                      `p1_css:cid=${r32(0x13bad0).toString(16)},cur=${r32(0x13badc).toString(16)},sel=${r32(0x13bae0).toString(16)},rec=${r32(0x13bae4).toString(16)},s7c=${r32(0x13bb04).toString(16)},tok=${r32(0x13bb08).toString(16)},pan=${r32(0x13bb0c).toString(16)},sf2=${r32(0x13bb10).toString(16)}`,
                      `p2_css:cid=${r32(0x13bb8c).toString(16)},cur=${r32(0x13bb98).toString(16)},sel=${r32(0x13bb9c).toString(16)},rec=${r32(0x13bba0).toString(16)},s7c=${r32(0x13bbc0).toString(16)},tok=${r32(0x13bbc4).toString(16)},pan=${r32(0x13bbc8).toString(16)},sf2=${r32(0x13bbcc).toString(16)}`,
                      `p3_css:cid=${r32(0x13bc48).toString(16)},cur=${r32(0x13bc54).toString(16)},sel=${r32(0x13bc58).toString(16)},rec=${r32(0x13bc5c).toString(16)},s7c=${r32(0x13bc7c).toString(16)},tok=${r32(0x13bc80).toString(16)},pan=${r32(0x13bc84).toString(16)},sf2=${r32(0x13bc88).toString(16)}`,
                      `p4_css:cid=${r32(0x13bd04).toString(16)},cur=${r32(0x13bd10).toString(16)},sel=${r32(0x13bd14).toString(16)},rec=${r32(0x13bd18).toString(16)},s7c=${r32(0x13bd38).toString(16)},tok=${r32(0x13bd3c).toString(16)},pan=${r32(0x13bd40).toString(16)},sf2=${r32(0x13bd44).toString(16)}`,
                      `fc=${r32(0x3cb30).toString(16)}`,
                      `sfc=${r32(0x3b6e4).toString(16)}`,
                    ];
                    _syncLog(`GP-CSS f=${f} ${cssVals.join(' ')}`);
                  }
                }
                // Arm bisect mode: per-frame hash broadcasts for the next 30
                // frames. The next divergence will be flagged at frame-exact
                // precision instead of 300-frame coarse granularity.
                //
                // Match-level cap: a SUSTAINED divergence (e.g., cycle-clock
                // drift in cp0/event queue) re-arms bisect on every detection,
                // turning a single root cause into thousands of per-frame
                // broadcasts that eat the frame budget. Cap at
                // RB_BISECT_MAX_PER_MATCH cycles — the first few captures give
                // us the data we need, later firings are wasted CPU. Field
                // test in match 768 fired bisect 1203× from one root cause.
                if (_knDeepDiagnostics && !_rbBisectActive && _rbBisectCount < RB_BISECT_MAX_PER_MATCH) {
                  _rbBisectActive = true;
                  _rbBisectFramesRemaining = 30;
                  _rbBisectCount++;
                  _syncLog(`RB-BISECT armed for ${_rbBisectFramesRemaining} frames after mismatch at f=${f}`);
                }
                // Intentionally LOG-ONLY in rollback mode. In-game resyncs feel
                // worse than gradual divergence — they snap the player out of
                // their muscle-memory loop. The point of rollback is invisible
                // recovery via prediction + replay; if the underlying state
                // determinism gap can't sustain that, the answer is to fix the
                // determinism gap, not to paper over it with snaps. The
                // RB-DIFF + RB-BYTES diagnostics below pinpoint WHERE state
                // diverges so we can chase it at the C level.
                // On mismatch, diff our cached block-hash snapshot (sampled at
                // the same frame we sent it to the peer) against the peer's
                // snapshot (sampled at their same frame). This is frame-exact
                // — no temporal skew. If peer hasn't arrived yet, the diff
                // will run when the message comes in (see rb-blocks handler).
                if (_knDeepDiagnostics) {
                  const peerBlocksHex = window._rbPendingBlocks?.[`${fStr}:${outcome.slot}`];
                  const localSnap = window._rbLocalBlocks?.[f];
                  const localTaint = window._rbLocalTaint?.[f];
                  if (peerBlocksHex && localSnap && localTaint) {
                    const diffs = [];
                    for (let b = 0; b < 128; b++) {
                      const hexStart = b * 8;
                      const peerHex = peerBlocksHex.slice(hexStart, hexStart + 8);
                      const peerVal = parseInt(peerHex, 16) >>> 0;
                      const localVal = localSnap[b] >>> 0;
                      if (peerVal !== localVal) {
                        diffs.push(
                          `blk${b}(0x${(b * 0x10000).toString(16)}${localTaint[b] ? ' TAINTED' : ''})=peer:${peerHex}/local:${localVal.toString(16).padStart(8, '0')}`,
                        );
                      }
                    }
                    if (diffs.length) {
                      _syncLog(
                        `RB-DIFF f=${f} ${diffs.length}/128 blocks differ: ${diffs.slice(0, 24).join(' ')}${diffs.length > 24 ? ` …+${diffs.length - 24}` : ''}`,
                      );
                      // Auto-dump first 256 bytes of each diverging UNTAINTED
                      // block. Tainted blocks are expected to differ — we don't
                      // need their bytes. Untainted divergence is the smoking
                      // gun and we want byte-level evidence.
                      if (tickMod._kn_get_rdram_ptr) {
                        const rdramPtr = tickMod._kn_get_rdram_ptr();
                        for (let b = 0; b < 128; b++) {
                          if (localTaint[b]) continue;
                          const hexStart = b * 8;
                          const peerHex = peerBlocksHex.slice(hexStart, hexStart + 8);
                          const peerVal = parseInt(peerHex, 16) >>> 0;
                          const localVal = localSnap[b] >>> 0;
                          if (peerVal === localVal) continue;
                          const off = rdramPtr + b * 0x10000;
                          const slice = new Uint8Array(tickMod.HEAPU8.buffer, off, 256);
                          const hex = Array.from(slice)
                            .map((x) => x.toString(16).padStart(2, '0'))
                            .join('');
                          _syncLog(`RB-BYTES f=${f} blk${b}(0x${(b * 0x10000).toString(16)}): ${hex}`);
                        }
                      }
                    } else {
                      _syncLog(`RB-DIFF f=${f} NO block diffs (hash mismatch must be outside RDRAM)`);
                    }
                  } else if (!peerBlocksHex) {
                    _syncLog(`RB-DIFF f=${f} (peer blocks not yet received)`);
                  } else if (!localSnap) {
                    _syncLog(`RB-DIFF f=${f} (local snapshot missing — non-checkpoint mismatch)`);
                  }

                  // ── Region diff (covers WHOLE savestate, not just RDRAM) ──
                  // The block diff above only sees RDRAM divergence. The 87
                  // mismatches in the 2026-04-07 field test all reported "NO
                  // block diffs", meaning divergence was in the non-RDRAM
                  // portion of the savestate (CPU regs / cp0 / cp1 / TLB /
                  // event queue / fb tracker). This region diff localizes
                  // exactly which 1/32-of-state slice diverged so we can map
                  // the divergence to a subsystem and decide whether to taint
                  // or fix it at the C level.
                  const peerRegionsCsv = window._rbPendingRegions?.[`${fStr}:${outcome.slot}`];
                  const localRegionsCsv = window._rbLocalRegions?.[f];
                  if (peerRegionsCsv && localRegionsCsv) {
                    const peerRegions = peerRegionsCsv.split(',');
                    const localRegions = localRegionsCsv.split(',');
                    if (peerRegions.length === localRegions.length) {
                      const NUM_REGIONS = peerRegions.length;
                      // Map region index → subsystem name based on savestate layout.
                      // mupen64plus savestate buffer is roughly:
                      //   header + ROM info + DMA regs (~64 KB)  → region 0
                      //   RDRAM (8 MB) → bulk of regions
                      //   SP mem + PIF + TLB LUT + cp0 + cp1 + cp2 + event queue
                      //   + fb tracker (~256 KB) → last 1-2 regions
                      // We use the C-side rdram_offset_in_state to compute exact
                      // boundaries. Falls back to "region N" if offsets unknown.
                      const stateSize = tickMod._kn_get_state_buffer_size?.() ?? 0;
                      const rdramOff = tickMod._kn_get_rdram_offset_in_state?.() ?? 0;
                      const regionSize = stateSize > 0 ? Math.floor(stateSize / NUM_REGIONS) : 0;
                      const regionLabel = (idx) => {
                        if (regionSize === 0) return `r${idx}`;
                        const start = idx * regionSize;
                        const end = idx === NUM_REGIONS - 1 ? stateSize : (idx + 1) * regionSize;
                        if (rdramOff > 0 && start < rdramOff) return `r${idx}:HEADER`;
                        if (rdramOff > 0 && start >= rdramOff && end <= rdramOff + 0x800000) return `r${idx}:RDRAM`;
                        if (rdramOff > 0 && start >= rdramOff + 0x800000) return `r${idx}:POST-RDRAM`;
                        return `r${idx}`;
                      };
                      const diffs = [];
                      const diffIdxs = [];
                      for (let i = 0; i < NUM_REGIONS; i++) {
                        if (peerRegions[i] !== localRegions[i]) {
                          diffs.push(`${regionLabel(i)}:peer=${peerRegions[i]}/local=${localRegions[i]}`);
                          diffIdxs.push(i);
                        }
                      }
                      if (diffs.length) {
                        _syncLog(
                          `RB-REGION-DIFF f=${f} ${diffs.length}/${NUM_REGIONS} regions differ rdramOff=0x${rdramOff.toString(16)} stateSize=${stateSize} regionSize=${regionSize}: ${diffs.slice(0, 16).join(' ')}${diffs.length > 16 ? ` …+${diffs.length - 16}` : ''}`,
                        );

                        // ── Byte dump for diverging regions ──
                        // Read raw bytes from the local savestate buffer for the
                        // first 8 diverging regions and log them as hex. The peer
                        // does the same on its side; we correlate via match_id
                        // when post-mortem-analyzing the session logs. This is
                        // the smoking gun: it tells us EXACTLY which bytes differ
                        // and lets us trace them back to a struct field in the
                        // mupen64plus savestate format.
                        if (tickMod._kn_get_state_for_frame) {
                          const statePtr = tickMod._kn_get_state_for_frame(f);
                          if (statePtr) {
                            // Sub-region bisect: each region is ~64 KB. Dumping
                            // only the first 256 bytes left the actual diverging
                            // bytes invisible — the 757/756 field test had the
                            // first-256 bytes byte-identical between peers but
                            // the region hashes still differed, meaning the
                            // diverging bytes were elsewhere in the chunk.
                            //
                            // Strategy: subdivide the diverging region into
                            // 256-byte sub-chunks, hash each with FNV-1a, send
                            // the sub-chunk hashes to the peer, and dump bytes
                            // for the sub-chunks that differ. We piggyback on
                            // rb-subhash:<frame>:<ri>:<csv> for the sub-hashes,
                            // matching peers via the existing _rbPending* maps.
                            //
                            // For now (single-pass without peer correlation),
                            // dump bytes at MULTIPLE offsets within the region:
                            // the start, plus 7 spread offsets, so we get a
                            // 256B × 8 = 2 KB sample of the 64 KB region. Most
                            // divergences should land in one of those samples.
                            const dumpCount = Math.min(8, diffIdxs.length);
                            const SUB_DUMPS_PER_REGION = 8;
                            for (let di = 0; di < dumpCount; di++) {
                              const ri = diffIdxs[di];
                              const regionStart = ri * regionSize;
                              // Sub-chunk hash array — lets the analyzer narrow
                              // divergence to a 256-byte window inside the region
                              // post-mortem (peer dumps are correlated by
                              // matchId + frame + region index).
                              try {
                                const subSize = 256;
                                const subCount = Math.floor(regionSize / subSize);
                                const subHashes = new Array(subCount);
                                const fullSlice = new Uint8Array(
                                  tickMod.HEAPU8.buffer,
                                  statePtr + regionStart,
                                  regionSize,
                                );
                                for (let si = 0; si < subCount; si++) {
                                  let hash = 2166136261;
                                  const base = si * subSize;
                                  for (let bi = 0; bi < subSize; bi++) {
                                    hash = Math.imul(hash ^ fullSlice[base + bi], 16777619) >>> 0;
                                  }
                                  subHashes[si] = hash;
                                }
                                // Stash + broadcast sub-hashes
                                if (!window._rbLocalSubHashes) window._rbLocalSubHashes = {};
                                const key = `${f}:${ri}`;
                                window._rbLocalSubHashes[key] = subHashes;
                                const subCsv = subHashes.map((h) => h.toString(16)).join(',');
                                for (const p of getActivePeers()) {
                                  if (p.dc?.readyState === 'open') {
                                    try {
                                      p.dc.send(`rb-subhash:${f}:${ri}:${subCsv}`);
                                    } catch (_) {}
                                  }
                                }
                                // Compare against peer sub-hashes if we have them
                                // — usually we don't yet on first detection, but
                                // the peer's response will correlate post-mortem.
                                const peerSubCsv = window._rbPendingSubHashes?.[`${key}:${outcome.slot}`];
                                const divergingSubs = [];
                                if (peerSubCsv) {
                                  const peerSubHashes = peerSubCsv.split(',');
                                  for (let si = 0; si < Math.min(subCount, peerSubHashes.length); si++) {
                                    const peerVal = parseInt(peerSubHashes[si], 16) >>> 0;
                                    if (peerVal !== subHashes[si] >>> 0) divergingSubs.push(si);
                                  }
                                }
                                // Decide which sub-chunks to dump:
                                //  - If we have peer sub-hashes and find divergences,
                                //    dump JUST those (precise targeting)
                                //  - Otherwise dump SUB_DUMPS_PER_REGION samples
                                //    spread across the region (broad coverage)
                                const dumpIdxs = divergingSubs.length
                                  ? divergingSubs.slice(0, 3)
                                  : Array.from({ length: Math.min(SUB_DUMPS_PER_REGION, 3) }, (_, k) =>
                                      Math.floor((k * subCount) / SUB_DUMPS_PER_REGION),
                                    );
                                for (const si of dumpIdxs) {
                                  const subOff = si * subSize;
                                  const slice = new Uint8Array(
                                    tickMod.HEAPU8.buffer,
                                    statePtr + regionStart + subOff,
                                    subSize,
                                  );
                                  const hex = Array.from(slice)
                                    .map((x) => x.toString(16).padStart(2, '0'))
                                    .join('');
                                  _syncLog(
                                    `RB-REGION-BYTES f=${f} ${regionLabel(ri)} sub=${si}/${subCount} off=0x${(regionStart + subOff).toString(16)} len=${subSize}: ${hex}`,
                                  );
                                }
                                if (divergingSubs.length) {
                                  _syncLog(
                                    `RB-SUBHASH-DIFF f=${f} r${ri} ${divergingSubs.length}/${subCount} sub-chunks differ: ${divergingSubs.slice(0, 16).join(',')}${divergingSubs.length > 16 ? `…+${divergingSubs.length - 16}` : ''}`,
                                  );
                                }
                              } catch (err) {
                                _syncLog(`RB-REGION-BYTES f=${f} r${ri} read failed: ${err}`);
                              }
                            }
                          }
                        }
                      } else {
                        _syncLog(`RB-REGION-DIFF f=${f} NO region diffs (hash sampling artefact?)`);
                      }
                    } else {
                      _syncLog(
                        `RB-REGION-DIFF f=${f} region count mismatch peer=${peerRegions.length} local=${localRegions.length}`,
                      );
                    }
                  } else if (!peerRegionsCsv) {
                    _syncLog(`RB-REGION-DIFF f=${f} (peer regions not yet received)`);
                  } else if (!localRegionsCsv) {
                    _syncLog(`RB-REGION-DIFF f=${f} (local regions snapshot missing)`);
                  }
                }
              }
              if (window._rbPendingBlocks) delete window._rbPendingBlocks[`${fStr}:${outcome.slot}`];
              if (window._rbPendingRegions) delete window._rbPendingRegions[`${fStr}:${outcome.slot}`];
            }
          }
        }
        // Clean up old block/region snapshots & prune old input maps every 300 frames (M1/M2).
        if (_frameNum > 0 && _frameNum % 300 === 0) {
          const checkFrameOfKey = (k) => parseInt(k.split(':')[0], 10);
          const staleBefore = _frameNum - 60;
          if (window._rbPendingBlocks) {
            for (const k of Object.keys(window._rbPendingBlocks)) {
              if (checkFrameOfKey(k) < staleBefore) delete window._rbPendingBlocks[k];
            }
          }
          if (window._rbPendingRegions) {
            for (const k of Object.keys(window._rbPendingRegions)) {
              if (checkFrameOfKey(k) < staleBefore) delete window._rbPendingRegions[k];
            }
          }
          if (window._rbPendingSubHashes) {
            for (const k of Object.keys(window._rbPendingSubHashes)) {
              if (checkFrameOfKey(k) < staleBefore) delete window._rbPendingSubHashes[k];
            }
          }
          if (window._rbLocalBlocks) {
            for (const f of Object.keys(window._rbLocalBlocks)) {
              if (parseInt(f, 10) < staleBefore) {
                delete window._rbLocalBlocks[f];
                delete window._rbLocalTaint[f];
              }
            }
          }
          if (window._rbLocalRegions) {
            for (const f of Object.keys(window._rbLocalRegions)) {
              if (parseInt(f, 10) < staleBefore) delete window._rbLocalRegions[f];
            }
          }
          if (window._rbLocalSubHashes) {
            for (const k of Object.keys(window._rbLocalSubHashes)) {
              if (parseInt(k.split(':')[0], 10) < staleBefore) delete window._rbLocalSubHashes[k];
            }
          }
          // M2: Bound _localInputs and _remoteInputs memory over long matches.
          // Retain enough history for MAX_CATCH_UP_FRAMES + rollback/resend margin.
          const inputPruneBefore = _frameNum - Math.max(MAX_CATCH_UP_FRAMES + 120, INPUT_PAST_WINDOW_FRAMES + 120);
          if (inputPruneBefore > 0) {
            for (const k of Object.keys(_localInputs)) {
              if (parseInt(k, 10) < inputPruneBefore) delete _localInputs[k];
            }
            for (const slot of Object.keys(_remoteInputs)) {
              const ring = _remoteInputs[slot];
              if (!ring) continue;
              for (const k of Object.keys(ring)) {
                if (parseInt(k, 10) < inputPruneBefore) delete ring[k];
              }
            }
          }
        }

        if (_frameNum % 60 === 0 && !(_frameNum % 300 === 0)) {
          const rbCount = tickMod._kn_get_rollback_count?.() ?? 0;
          const predCount = tickMod._kn_get_prediction_count?.() ?? 0;
          const correctCount = tickMod._kn_get_correct_predictions?.() ?? 0;
          const maxD = tickMod._kn_get_max_depth?.() ?? 0;
          _syncLog(`C-STATE f=${_frameNum} rb=${rbCount} pred=${predCount} correct=${correctCount} maxD=${maxD}`);
        }

        // Debug overlay
        if (_frameNum % 15 === 0) {
          const dbg = document.getElementById('np-debug');
          if (dbg) {
            dbg.style.display = '';
            const rb = tickMod._kn_get_rollback_count?.() ?? 0;
            const pred = tickMod._kn_get_prediction_count?.() ?? 0;
            const correct = tickMod._kn_get_correct_predictions?.() ?? 0;
            const maxD = tickMod._kn_get_max_depth?.() ?? 0;
            dbg.textContent = `F:${_frameNum} fps:${_fpsCurrent} slot:${_playerSlot} delay:${DELAY_FRAMES} rb:${rb} pred:${pred} correct:${correct} maxD:${maxD}`;
          }
        }
        if (_knScreenshots() && _frameNum > 0 && _frameNum % _diag.SCREENSHOT_INTERVAL === 0) {
          _diag.captureAndSendScreenshot();
        }
        // P0-1 funnel: fire milestone_reached once when the player reaches
        // ~30 seconds of sustained gameplay (frame 1800 at 60fps). This is the
        // "actually played, not just loaded" signal for the reliability funnel.
        if (!_funnelMilestoneSent && _frameNum >= 1800) {
          _funnelMilestoneSent = true;
          KNEvent('milestone_reached', '', { frame: 1800 });
        }
        _markTickReturn('end:c-rollback');
        return;
      } catch (eCR) {
        _markTickReturn('unmarked:c-rollback-throw');
        // A throw out of the C engine's tick is a WASM trap: the engine and
        // the core are left mid-frame, replay state half set. Going on would
        // mean dropping the rollback it could not apply (this page's state
        // splits from the others') or running this page without rollback
        // while the others keep it, which diverges as well. So it is fatal,
        // as a trap in the core's frame step is (FATAL-CORE-ABORT): the page
        // stops and says the emulator crashed, and the other players drop it
        // at the input deadline (docs/netplay-invariants.md).
        const cp = _tickLastCheckpoint;
        // Kept for offline inspection (tests/rb-demo-freeze-detector.mjs).
        try {
          if (!window.__knCRollbackThrowSamples) window.__knCRollbackThrowSamples = [];
          if (window.__knCRollbackThrowSamples.length < 5) {
            const m = window.EJS_emulator?.gameManager?.Module;
            let cDebugTail = '';
            try {
              if (m?._kn_get_debug_log) {
                const ptr = m._kn_get_debug_log();
                const full = ptr ? (m.UTF8ToString ? m.UTF8ToString(ptr) : window.UTF8ToString?.(ptr)) : '';
                if (typeof full === 'string') cDebugTail = full.slice(-2400);
              }
            } catch (_) {}
            window.__knCRollbackThrowSamples.push({
              t: performance.now(),
              cp,
              f: _frameNum,
              msg: eCR?.message || String(eCR),
              stack: (eCR?.stack || '').slice(0, 4000),
              frameAdv: _frameAdvRaw,
              replayDepth: m?._kn_get_replay_depth?.() ?? -1,
              pendingRb: m?._kn_peek_pending_rollback?.() ?? -1,
              rbFrame: m?._kn_get_frame?.() ?? -1,
              rollbackCount: m?._kn_get_rollback_count?.() ?? -1,
              failedRollbacks: m?._kn_get_failed_rollbacks?.() ?? -1,
              wasmMemSize: m?.HEAPU8?.byteLength ?? -1,
              cDebugTail,
            });
          }
        } catch (_) {}
        try {
          _syncLog(`C-ROLLBACK-THROW lastCp=${cp} f=${_frameNum} err=${(eCR?.message || String(eCR)).slice(0, 200)}`);
          console.error('[lockstep] C-rollback tick threw at cp=', cp, eCR);
        } catch (_) {}
        _handleCoreFatal('c-rollback', eCR);
        return;
      }
    }
  };

  // -- Input read ------------------------------------------------------------

  // ── Virtual gamepad (EJS touch controls) capture ──────────────────────
  // EJS calls simulateInput(player, button, value) directly into WASM.
  // We intercept it to track which buttons are held, so readLocalInput()
  // can include touch inputs in the netplay bitmask.
  // Touch state lives in KNState.touchInput — shared with VirtualGamepad
  // via the global namespace (no fragile object-reference passing).

  const hookVirtualGamepad = () => {
    const gm = window.EJS_emulator?.gameManager;
    if (!gm || gm._kn_hooked) return;
    gm.simulateInput = (player, index, value) => {
      // Only capture player 0 (local player's touch input)
      if (player === 0) {
        // Suppress input while EJS menus/popups are open.  The virtual
        // gamepad touch handlers in EmulatorJS don't check for menus
        // (unlike the keyboard/gamepad handlers), so tapping the screen
        // while the settings bar or a popup is visible sends spurious
        // inputs that desync mobile players.
        const ejs = window.EJS_emulator;
        if (ejs) {
          if (ejs.settingsMenuOpen) return;
          if (ejs.isPopupOpen?.()) return;
          if (ejs.elements?.menu && !ejs.elements.menu.classList.contains('ejs_menu_bar_hidden')) return;
        }
        KNState.touchInput[index] = value;
      }
      // Don't call original — our writeInputToMemory handles input delivery.
      // Letting EJS also write would double-apply and bypass lockstep.
    };
    gm._kn_hooked = true;
    _syncLog('hooked EJS simulateInput for touch capture');
  };

  const readLocalInput = (authorFrame = false) =>
    KNShared.readLocalInput(_playerSlot, _p1KeyMap, _heldKeys, authorFrame);

  // See KNShared.createStickDeadband: held-stick jitter would otherwise
  // mispredict every frame now that the C engine matches predictions exactly.
  const _deadbandStick = KNShared.createStickDeadband();

  if (_isLocalDev) {
    window.debugInput = () => {
      window._debugInputUntil = performance.now() + 3000;
      console.log('[input-debug] Logging input for 3 seconds — press buttons now');
    };
  }

  // -- Inline Web Worker for hash + compress/decompress ----------------------
  //
  // Offloads CPU-intensive sync work (FNV-1a hash, gzip compress/decompress)
  // to a dedicated thread so the main thread tick loop isn't blocked.

  let _syncWorker = null;
  let _syncWorkerFailed = false;
  let _syncWorkerCallbacks = {}; // id -> callback
  let _syncWorkerNextId = 0;

  const getSyncWorker = () => {
    if (_syncWorkerFailed) return null;
    if (_syncWorker) return _syncWorker;
    const code = [
      'function fnv1a(bytes) {',
      '  var h = 0x811c9dc5, len = bytes.length;',
      '  for (var i = 0; i < len; i++) { h ^= bytes[i]; h = Math.imul(h, 0x01000193); }',
      '  return h | 0;',
      '}',
      'async function compress(bytes) {',
      '  var cs = new CompressionStream("gzip");',
      '  var w = cs.writable.getWriter(); w.write(bytes); w.close();',
      '  var r = cs.readable.getReader(), chunks = [];',
      '  while (true) { var res = await r.read(); if (res.value) chunks.push(res.value); if (res.done) break; }',
      '  var out = new Uint8Array(chunks.reduce(function(a,c){return a+c.length},0)), off=0;',
      '  for (var i=0;i<chunks.length;i++){out.set(chunks[i],off);off+=chunks[i].length;}',
      '  return out;',
      '}',
      'var MAX_DECOMPRESSED_BYTES = ' + MAX_DECOMPRESSED_BYTES + ';',
      'async function decompress(bytes) {',
      '  var ds = new DecompressionStream("gzip");',
      '  var w = ds.writable.getWriter(); w.write(bytes).catch(function(){}); w.close().catch(function(){});',
      '  var r = ds.readable.getReader(), chunks = [], total = 0;',
      '  while (true) {',
      '    var res = await r.read();',
      '    if (res.value) {',
      '      total += res.value.length;',
      '      if (total > MAX_DECOMPRESSED_BYTES) {',
      '        try { await r.cancel(); } catch (_) {}',
      '        throw new Error("Decompressed state exceeds " + MAX_DECOMPRESSED_BYTES + " bytes");',
      '      }',
      '      chunks.push(res.value);',
      '    }',
      '    if (res.done) break;',
      '  }',
      '  var out = new Uint8Array(total), off = 0;',
      '  for (var i=0;i<chunks.length;i++){out.set(chunks[i],off);off+=chunks[i].length;}',
      '  return out;',
      '}',
      'onmessage = async function(e) {',
      '  var msg = e.data, id = msg.id;',
      '  try {',
      '    if (msg.type === "hash") {',
      '      postMessage({id:id, hash: fnv1a(msg.data)});',
      '    } else if (msg.type === "hash-and-compress") {',
      '      var hash = fnv1a(msg.data);',
      '      var compressed = await compress(msg.data);',
      '      postMessage({id:id, hash:hash, compressed:compressed}, [compressed.buffer]);',
      '    } else if (msg.type === "compress") {',
      '      var c = await compress(msg.data);',
      '      postMessage({id:id, data:c}, [c.buffer]);',
      '    } else if (msg.type === "decompress") {',
      '      var d = await decompress(msg.data);',
      '      postMessage({id:id, data:d}, [d.buffer]);',
      '    } else if (msg.type === "xor") {',
      '      var data = msg.data, base = msg.base, len = base.length;',
      '      var out = new Uint8Array(len);',
      '      if ((base.byteOffset & 3) === 0 && (data.byteOffset & 3) === 0) {',
      '        var len32 = len >>> 2;',
      '        var b32 = new Uint32Array(base.buffer, base.byteOffset, len32);',
      '        var d32 = new Uint32Array(data.buffer, data.byteOffset, len32);',
      '        var o32 = new Uint32Array(out.buffer, 0, len32);',
      '        for (var i = 0; i < len32; i++) o32[i] = b32[i] ^ d32[i];',
      '        for (var i = len32 * 4; i < len; i++) out[i] = base[i] ^ data[i];',
      '      } else {',
      '        for (var i = 0; i < len; i++) out[i] = base[i] ^ data[i];',
      '      }',
      '      postMessage({id:id, data:out}, [out.buffer]);',
      '    } else if (msg.type === "compress-and-encode") {',
      '      var c2 = await compress(msg.data);',
      '      var chunkSize = 32768, binary = "";',
      '      for (var j = 0; j < c2.length; j += chunkSize) {',
      '        binary += String.fromCharCode.apply(null, c2.subarray(j, Math.min(j + chunkSize, c2.length)));',
      '      }',
      '      postMessage({id:id, data:btoa(binary), rawSize:msg.data.length, compressedSize:c2.length});',
      '    } else if (msg.type === "decode-and-decompress") {',
      '      var bin = atob(msg.data), arr = new Uint8Array(bin.length);',
      '      for (var k = 0; k < bin.length; k++) arr[k] = bin.charCodeAt(k);',
      '      var d2 = await decompress(arr);',
      '      postMessage({id:id, data:d2}, [d2.buffer]);',
      '    }',
      '  } catch(err) { postMessage({id:id, error: err.message}); }',
      '};',
    ].join('\n');
    try {
      const blob = new Blob([code], { type: 'application/javascript' });
      _syncWorkerUrl = URL.createObjectURL(blob);
      _syncWorker = new Worker(_syncWorkerUrl);
    } catch (err) {
      _syncWorkerFailed = true;
      if (_syncWorkerUrl) {
        URL.revokeObjectURL(_syncWorkerUrl);
        _syncWorkerUrl = null;
      }
      _syncLog(`sync worker creation failed: ${err?.message || err} — using main-thread fallback`);
      return null;
    }
    _syncWorker.onmessage = (e) => {
      const cb = _syncWorkerCallbacks[e.data.id];
      if (cb) {
        delete _syncWorkerCallbacks[e.data.id];
        cb(e.data);
      }
    };
    _syncWorker.onerror = (err) => {
      const msg = err?.message || 'Sync worker error';
      _syncLog(`sync worker error: ${msg} — falling back to main thread`);
      _syncWorkerFailed = true;
      if (_syncWorker) {
        try {
          _syncWorker.terminate();
        } catch (_) {}
        _syncWorker = null;
      }
      if (_syncWorkerUrl) {
        URL.revokeObjectURL(_syncWorkerUrl);
        _syncWorkerUrl = null;
      }
      const failed = _syncWorkerCallbacks;
      _syncWorkerCallbacks = {};
      for (const cb of Object.values(failed)) cb({ error: msg });
    };
    return _syncWorker;
  };

  const workerPost = (msg, opts) =>
    new Promise((resolve, reject) => {
      if (typeof _syncWorkerFailed !== 'undefined' && _syncWorkerFailed) {
        reject(new Error('Sync worker unavailable'));
        return;
      }
      const worker = getSyncWorker();
      if (!worker) {
        reject(new Error('Sync worker unavailable'));
        return;
      }
      const id = _syncWorkerNextId++;
      msg.id = id;
      _syncWorkerCallbacks[id] = (result) => {
        if (result.cancelled) reject(new DOMException('Match stopped', 'AbortError'));
        else if (result.error) reject(new Error(result.error));
        else resolve(result);
      };
      // Transfer ArrayBuffers zero-copy only when caller allows detaching.
      // Compress/decompress paths pass transfer:false so main retains an intact
      // buffer for main-thread fallback if the worker errors or crashes.
      const transfer = [];
      if (opts?.transfer !== false) {
        if (msg.data?.buffer) transfer.push(msg.data.buffer);
        if (msg.base?.buffer) transfer.push(msg.base.buffer);
      }
      try {
        worker.postMessage(msg, transfer);
      } catch (err) {
        delete _syncWorkerCallbacks[id];
        reject(err);
      }
    });

  // -- Compression helpers (delegate to worker when available) ---------------

  async function compressState(bytes) {
    try {
      const result = await workerPost({ type: 'compress', data: bytes }, { transfer: false });
      return result.data;
    } catch (e) {
      if (e?.name === 'AbortError') throw e;
      // Worker fallback: compress on main thread
      return compressStateFallback(bytes);
    }
  }

  async function compressStateFallback(bytes) {
    const cs = new CompressionStream('gzip');
    const writer = cs.writable.getWriter();
    writer.write(bytes);
    writer.close();
    const reader = cs.readable.getReader();
    const chunks = [];
    while (true) {
      const result = await reader.read();
      if (result.value) chunks.push(result.value);
      if (result.done) break;
    }
    const out = new Uint8Array(chunks.reduce((a, c) => a + c.length, 0));
    let offset = 0;
    for (let i = 0; i < chunks.length; i++) {
      out.set(chunks[i], offset);
      offset += chunks[i].length;
    }
    return out;
  }

  async function decompressState(bytes) {
    try {
      const result = await workerPost({ type: 'decompress', data: bytes }, { transfer: false });
      return result.data;
    } catch (e) {
      if (e?.name === 'AbortError' || e?.message?.includes('Decompressed state exceeds')) throw e;
      // Worker fallback: decompress on main thread
      const ds = new DecompressionStream('gzip');
      const writer = ds.writable.getWriter();
      writer.write(bytes).catch(() => {});
      writer.close().catch(() => {});
      const reader = ds.readable.getReader();
      const chunks = [];
      let total = 0;
      while (true) {
        const result2 = await reader.read();
        if (result2.value) {
          total += result2.value.length;
          if (total > MAX_DECOMPRESSED_BYTES) {
            try {
              await reader.cancel();
            } catch (_) {}
            throw new Error(`Decompressed state exceeds ${MAX_DECOMPRESSED_BYTES} bytes`);
          }
          chunks.push(result2.value);
        }
        if (result2.done) break;
      }
      const out = new Uint8Array(total);
      let offset = 0;
      for (let i = 0; i < chunks.length; i++) {
        out.set(chunks[i], offset);
        offset += chunks[i].length;
      }
      return out;
    }
  }

  const uint8ToBase64 = (bytes) => {
    const chunkSize = 32768;
    let binary = '';
    for (let i = 0; i < bytes.length; i += chunkSize) {
      const chunk = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
      binary += String.fromCharCode.apply(null, chunk);
    }
    return btoa(binary);
  };

  const base64ToUint8 = (b64) => {
    const binary = atob(b64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  };

  // -- Combined compress+encode / decode+decompress (worker-offloaded) -------

  async function compressAndEncode(bytes) {
    try {
      const result = await workerPost({ type: 'compress-and-encode', data: bytes }, { transfer: false });
      return result;
    } catch (e) {
      if (e?.name === 'AbortError') throw e;
      // Fallback: main thread
      const compressed = await compressStateFallback(bytes);
      return {
        data: uint8ToBase64(compressed),
        rawSize: bytes.length,
        compressedSize: compressed.length,
      };
    }
  }

  async function decodeAndDecompress(b64) {
    try {
      const result = await workerPost({ type: 'decode-and-decompress', data: b64 });
      return result.data;
    } catch (e) {
      if (e?.name === 'AbortError' || e?.message?.includes('Decompressed state exceeds')) throw e;
      // Fallback: main thread
      const compressed = base64ToUint8(b64);
      return decompressState(compressed);
    }
  }

  // -- Keyboard / input setup ------------------------------------------------

  const setupKeyTracking = () => {
    _p1KeyMap = KNShared.setupKeyTracking(_p1KeyMap, _heldKeys);
  };

  // -- Async state sync (compress/decompress via Web Worker) -----------------

  let _pushingSyncState = false; // debounce concurrent sync-request handling
  // Requests that came in while a state was being sent, by target sid ('' for
  // every guest): sent next, newest options kept. A paced transfer lasts as
  // long as the link takes, so dropping them, as before, would lose a guest's
  // request for as long (its request deadline would ask again 8 s later).
  // One shared completion per target serves coordinated callers. Fire-and-forget
  // wire requests update options without retaining another Promise or Effect fiber.
  const _queuedSyncPushes = new Map(); // key -> { options, resolve, promise }
  const _runQueuedSyncPush = () => {
    const next = _queuedSyncPushes.entries().next();
    if (next.done) return;
    const [sid, entry] = next.value;
    _queuedSyncPushes.delete(sid);
    pushSyncState(sid || null, false, entry.options).then(
      (result) => entry.resolve?.(result),
      () => entry.resolve?.(null),
    );
  };
  let _proactivePushInFlight = false; // separate flag so proactive pushes never block explicit sync-requests

  // Guest only: the base a delta from an older host is applied onto. This host
  // sends no deltas (pushSyncState), so it keeps no base of its own.
  let _lastSyncState = null;

  const _setLastSyncState = (state, reason) => {
    _lastSyncState = state;
    _syncLog(`deltaBase ${state ? 'SET' : 'NULL'} reason=${reason} frame=${_frameNum} size=${state?.length ?? 0}`);
  };

  // Reserve the capture for an owner-proof incident without overlapping
  // another native capture that has already started.
  const _openCapturePublication = (plan, attempts, now) => {
    if (
      !_useCRollback ||
      !_hasKnSync ||
      (_isSmashRemix() && !_readMenuPhase().gameplay) ||
      _playerSlot !== 0 ||
      _phase !== PHASE_RUNNING ||
      _lateJoinHoldsFrame() ||
      _lateJoinServing.size ||
      _pushingSyncState ||
      _proactivePushInFlight ||
      _recoveryTransfers.size() ||
      plan.capture.epoch !== _syncQueueEpoch ||
      plan.capture.frame !== _frameNum
    )
      return;
    return _recovery.openPublication(plan, attempts, now);
  };

  const _deferMatchCapture = (key, sid, run) => {
    const epoch = _syncQueueEpoch;
    const gen = _syncQueueGen[sid] || 0;
    const peer = _peers[sid];
    const socketId = _knownPlayers[sid]?.socketId;
    const now = performance.now();
    return _recovery.publication.defer(
      {
        key,
        epoch,
        deadline: now + SYNC_COORD_TIMEOUT_MS,
        run: () =>
          epoch === _syncQueueEpoch &&
          performance.now() < now + SYNC_COORD_TIMEOUT_MS &&
          (!sid ||
            (gen === (_syncQueueGen[sid] || 0) && peer === _peers[sid] && socketId === _knownPlayers[sid]?.socketId))
            ? run()
            : Promise.resolve(null),
      },
      now,
    );
  };

  // Experimental fault-only owner path. Existing recovery owns retries.
  let _ownerRepair = null;
  // Keep provenance while a sampled input is cached. It can prove a frame
  // only after a channel accepts it and only in the current input timeline.
  const _authoredOwnerInputs = new Map();
  const _normalOwnerMode = (pendingInit = false) =>
    _phase === PHASE_RUNNING &&
    (_useCRollback || pendingInit) &&
    _hasKnSync &&
    // Remix menu and transition inputs keep their legacy behavior.
    (!_isSmashRemix() || _readMenuPhase().gameplay) &&
    !_isSpectator &&
    !_demoMode &&
    _activeRoster?.size >= 3 &&
    _activeRoster.size <= 4;
  const _ownerTuple = (i) => [i.buttons, i.lx, i.ly, i.cx, i.cy];
  const _rememberAuthoredOwnerInput = (frame, input, pendingInit = false) => {
    if (_playerSlot === 0 || !socket?.id || !KNState.matchId || !_normalOwnerMode(pendingInit)) return;
    _authoredOwnerInputs.set(frame, {
      match: KNState.matchId,
      epoch: _syncQueueEpoch,
      sid: socket.id,
      slot: _playerSlot,
      input,
      value: _ownerTuple(input),
      sent: false,
    });
    if (_authoredOwnerInputs.size > INPUT_PAST_WINDOW_FRAMES)
      _authoredOwnerInputs.delete(_authoredOwnerInputs.keys().next().value);
  };
  const _currentAuthoredOwnerInput = (frame) => {
    const input = _authoredOwnerInputs.get(frame);
    if (
      !input ||
      input.match !== KNState.matchId ||
      input.epoch !== _syncQueueEpoch ||
      input.sid !== socket?.id ||
      input.slot !== _playerSlot ||
      input.input !== _localInputs[frame]
    )
      return undefined;
    return input;
  };
  const _confirmAuthoredOwnerInput = (frame) => {
    if (_playerSlot === 0) return;
    const input = _currentAuthoredOwnerInput(frame);
    if (input && !input.sent) input.sent = true;
  };
  const _ownerSession = () => {
    if (!_normalOwnerMode() || !socket?.id || !KNState.matchId) return null;
    const member = (slot, peerKey, sid, gen) => ({
      identity: { match: KNState.matchId, epoch: _syncQueueEpoch, slot, sid, gen },
      peerKey,
      active: true,
      original: true,
    });
    if (!_activeRoster.has(_playerSlot)) return null;
    const self = member(_playerSlot, socket.id, socket.id, 0);
    const members = [self];
    for (const [key, peer] of Object.entries(_peers)) {
      if (
        !_activeRoster.has(peer.slot) ||
        _isPeerPendingLateJoin(key, peer) ||
        peer._intentionalLeave ||
        peer.synthetic ||
        peer.reconnecting ||
        _peerPhantom[peer.slot] ||
        !_peerConnectionLive(peer)
      )
        continue;
      const sid = _knownPlayers[key]?.socketId;
      if (sid) members.push(member(peer.slot, key, sid, _syncQueueGen[key] || 0));
    }
    if (members.length !== _activeRoster.size || new Set(members.map((m) => m.identity.slot)).size !== members.length)
      return null;
    return { running: true, mode: 'normal-native', self, members };
  };
  const _ownerRelay = () =>
    window.KNCore.recovery.createOwnerProofRelay({
      socket: () => socket,
      transport: { emit: (event, msg) => socket.emit(event, msg) },
      session: _ownerSession,
      checkRelayed: window.KNCore.checkRelayed,
      now: () => performance.now(),
      getProof: (token) => (_ownerRepair?.proof.token === token ? _ownerRepair.proof : undefined),
      getAuthoredInput: (id) => {
        const input = _currentAuthoredOwnerInput(id);
        return input?.sent ? { authored: true, value: input.value } : undefined;
      },
      confirmed: (owner) => {
        const result = new Map();
        for (const f of _ownerRepair?.proof.missing || []) {
          const i = _remoteInputs[owner.identity.slot]?.[f];
          if (i && i !== KNShared.ZERO_INPUT) result.set(f, _ownerTuple(i));
        }
        return result;
      },
    });
  const _currentOwnerRepairMember = (record, view) =>
    view?.members.find((m) => {
      const owner = record.proof.owner;
      const local = m.identity;
      return (
        m.peerKey === record.peerKey &&
        owner.sid === local.sid &&
        owner.gen === local.gen &&
        owner.match === local.match &&
        owner.epoch === local.epoch &&
        owner.slot === local.slot
      );
    });
  const _ownerTopology = (view) =>
    view.members
      .filter((m) => m.identity.slot !== 0)
      .map((m) => ({ slot: m.identity.slot, id: m.peerKey, generation: m.identity.gen }));
  const _readOwnerPacket = (raw) => {
    const result = _ownerRelay().onMessage(raw);
    if (result?.kind !== 'accepted' || !_ownerRepair || _ownerRepair.fed || result.epoch !== _syncQueueEpoch) return;
    _ownerRepair.proof = result.next;
  };
  const _startOwnerRepair = (peer, oldest, attempts, now) => {
    if (
      _ownerRepair ||
      _catchUpTo >= 0 ||
      !globalThis.crypto?.randomUUID ||
      !_normalOwnerMode() ||
      !window.KNCore?.recovery?.openOwnerInputProof
    )
      return false;
    const view = _ownerSession();
    const owner = view?.members.find((m) => m.identity.slot === peer.slot && _peers[m.peerKey] === peer);
    const mod = window.EJS_emulator?.gameManager?.Module;
    const failed = mod?._kn_get_failed_rollbacks?.();
    if (
      !owner ||
      !Number.isSafeInteger(failed) ||
      failed < 0 ||
      mod._kn_get_frame?.() !== _frameNum ||
      mod._kn_get_replay_depth?.() !== 0 ||
      mod._kn_peek_pending_rollback?.() !== -1
    )
      return false;
    const upper = _frameNum - DELAY_FRAMES;
    const lower = Math.max(0, upper - KN_MAX_VISIBLE_ROLLBACK_DEPTH);
    if (oldest < lower || oldest > upper) return false;
    const ids = [];
    for (const { peer: p, frame } of _missingConsumedInputs()) {
      if (p !== peer || frame < lower) return false;
    }
    for (let f = Math.max(lower, _inputFloor(peer.slot)); f <= upper; f++) {
      const input = _remoteInputs[peer.slot]?.[f];
      if (!input || input === KNShared.ZERO_INPUT) ids.push(f);
    }
    if (!ids.includes(oldest)) return false;
    const proof = window.KNCore.recovery.openOwnerInputProof({
      owner: owner.identity,
      token: globalThis.crypto.randomUUID(),
      frame: _frameNum,
      delay: DELAY_FRAMES,
      cap: KN_MAX_VISIBLE_ROLLBACK_DEPTH,
      missing: ids,
      now,
      ttl: 1000,
    });
    if (!proof) return false;
    const topology = _ownerTopology(view);
    const recipients = topology.filter((p) => attempts.some((a) => a.sid === p.id && a.slot === p.slot));
    const publication = _openCapturePublication(
      {
        capture: {
          epoch: _syncQueueEpoch,
          frame: _frameNum,
          deadline: now + 1000,
          deliveryDeadline: now + OVERDUE_PUSH_QUIET_MS,
          maxBytes: 24 * 1024 * 1024,
          owner: { id: owner.peerKey, generation: owner.identity.gen },
          recipients,
        },
        owners: topology.filter((p) => p.id === owner.peerKey),
        topology,
      },
      attempts,
      now,
    );
    if (!publication) return false;
    _ownerRepair = { proof, publication, attempts, peerKey: owner.peerKey, failed, mod, fed: false };
    _networkQualityShadow?.clear();
    if (!_ownerRelay().sendRequest(proof)) {
      _ownerRepair = null;
      _recovery.publication.cancelActive(_syncQueueEpoch, now);
      return false;
    }
    _syncLog(`OWNER-INPUT-PROOF-HOLD f=${_frameNum} slot=${peer.slot} ids=${ids.length}`);
    return true;
  };
  const _fallbackOwnerRepair = (record, reason) => {
    if (_ownerRepair !== record) return;
    _ownerRepair = null;
    _recovery.publication.cancelActive(_syncQueueEpoch, performance.now());
    _syncLog(`OWNER-INPUT-PROOF-FALLBACK unverified reason=${reason} f=${_frameNum}`);
    const attempts = record.attempts.filter((a) => _recovery.current(a));
    if (attempts.length && record.proof.owner.epoch === _syncQueueEpoch)
      pushSyncState(null, false, { escalation: attempts });
  };

  // Called after normal local input sends. Only an already armed incident
  // enters here: waiting suppresses forward simulation, not networking.
  const _serviceOwnerRepair = (mod) => {
    const r = _ownerRepair;
    if (!r) return 'pass';
    const now = performance.now();
    const view = _ownerSession();
    const owner = _currentOwnerRepairMember(r, view);
    const depth = mod?._kn_get_replay_depth?.() ?? 0;
    const pending = (mod?._kn_peek_pending_rollback?.() ?? -1) >= 0;
    const replaying = depth > 0 || pending;
    if (
      !owner ||
      r.mod !== mod ||
      !_recovery.ownsPublication(r.publication, r.attempts) ||
      now >= r.proof.deadline ||
      !_recovery.publication.holding()
    ) {
      // The established fallback must not take its snapshot halfway through
      // native replay. Never call the sealed path after its deadline.
      if (r.fed && r.mod === mod && replaying) return 'replay';
      _fallbackOwnerRepair(r, 'expired or changed capture scope');
      return 'hold';
    }
    if (!r.fed) {
      if (
        now >= r.proof.deadline ||
        mod._kn_get_frame() !== r.proof.frame ||
        _frameNum !== r.proof.frame ||
        replaying
      ) {
        _fallbackOwnerRepair(r, 'proof not ready at the retained frame');
        return 'hold';
      }
      if (r.proof.accepted.size < r.proof.missing.size) return 'hold';
      const peer = _peers[r.peerKey];
      const slot = peer?.slot;
      const feed = [];
      for (const [f, v] of r.proof.accepted) {
        if (f < _inputFloor(slot)) {
          _fallbackOwnerRepair(r, 'input floor changed');
          return 'hold';
        }
        const current = _remoteInputs[slot]?.[f];
        if (current && current !== KNShared.ZERO_INPUT) {
          if (_ownerTuple(current).some((n, i) => n !== v[i])) {
            _fallbackOwnerRepair(r, 'conflicting current owner receipt');
            return 'hold';
          }
        } else feed.push([f, v]);
      }
      r.fed = true;
      for (const [f, [buttons, lx, ly, cx, cy]] of feed) {
        if (!_processInputPacket(r.peerKey, peer, KNShared.encodeInput(f, { buttons, lx, ly, cx, cy }).buffer)) {
          _fallbackOwnerRepair(r, 'normal input path refused proof');
          return 'hold';
        }
      }
      _recovery.publication.owner(
        r.publication,
        {
          epoch: _syncQueueEpoch,
          complete: true,
          currentOwner: { id: r.peerKey, slot, generation: owner.identity.gen },
        },
        now,
      );
    }
    // A live replay must consume newly queued inputs through the ordinary
    // native feeder. Completion later uses the existing replay-done hook.
    _drainPendingCInputs(mod);
    if ((mod._kn_get_replay_depth?.() ?? 0) > 0 || (mod._kn_peek_pending_rollback?.() ?? -1) >= 0) return 'replay';
    const observe = () => {
      const active = _ownerSession();
      const current = _currentOwnerRepairMember(r, active);
      const failed = mod._kn_get_failed_rollbacks();
      const stillAgrees = [...r.proof.accepted].every(([id, value]) => {
        const input = _remoteInputs[r.proof.owner.slot]?.[id];
        return input && input !== KNShared.ZERO_INPUT && _ownerTuple(input).every((n, i) => n === value[i]);
      });
      return {
        activeOwners: active ? _ownerTopology(active) : [],
        allRequiredInputsConfirmed:
          !!current &&
          stillAgrees &&
          _liveStateConfirmed(mod) &&
          window.KNCore.recovery.ownerInputCaptureAllowed(r.proof, current.identity, performance.now(), {
            frame: mod._kn_get_frame(),
            pendingRollback: mod._kn_peek_pending_rollback() >= 0,
            replayDepth: mod._kn_get_replay_depth(),
            failedRollbacks: failed,
            initialFailures: r.failed,
            confirmedConsumedInputs: true,
          }),
        initialFailedRollbacks: r.failed,
      };
    };
    const result = _sealAndPublishCapture(r.publication, observe, r.attempts);
    if (!result) {
      _fallbackOwnerRepair(r, 'native replay could not prove a same-frame snapshot');
      return 'hold';
    }
    _ownerRepair = null;
    _syncLog(`OWNER-INPUT-PROOF-SEALED f=${r.proof.frame} slot=${r.proof.owner.slot}`);
    return 'hold'; // existing next tick is first forward step
  };

  const _ownedCaptureScope = (target) => ({
    epoch: _syncQueueEpoch,
    recipient: { slot: target.peer.slot, id: target.sid, generation: target.gen },
  });

  const _sealAndPublishCapture = (token, observe, attempts) => {
    if (_hostReconnectBlocksNativeCapture()) return null;
    if (!_recovery.ownsPublication(token, attempts)) return null;
    const mod = window.EJS_emulator?.gameManager?.Module;
    if (!mod?._kn_sync_read || !mod._kn_get_frame || !mod._kn_get_replay_depth || !mod._kn_peek_pending_rollback)
      return null;
    const nativeFence = () => {
      const evidence = observe();
      return {
        ...evidence,
        epoch: _syncQueueEpoch,
        jsFrame: _frameNum,
        nativeFrame: mod._kn_get_frame(),
        replayDepth: mod._kn_get_replay_depth(),
        pendingRollback: mod._kn_peek_pending_rollback() >= 0,
        failedRollbacks: mod._kn_get_failed_rollbacks?.() ?? -1,
        allRequiredInputsConfirmed:
          evidence.allRequiredInputsConfirmed && window.EJS_emulator?.gameManager?.Module === mod,
      };
    };
    // Taken in the same read as the state, under the same fence.
    let capturedExtras = null;
    const sealed = _recovery.publication.seal(
      token,
      () => performance.now(),
      nativeFence,
      () => {
        ensureSyncBuffer();
        if (!_syncBufPtr || _syncBufSize <= 0) return new Uint8Array();
        const written = mod._kn_sync_read(_syncBufPtr, _syncBufSize);
        if (!(written > 0 && written <= _syncBufSize)) return new Uint8Array();
        capturedExtras = _captureResyncExtras(mod);
        return new Uint8Array(mod.HEAPU8.buffer, _syncBufPtr, written);
      },
    );
    if (!sealed) return null;
    return pushSyncState(null, false, { escalation: attempts, capturedPublication: token, capturedExtras });
  };

  // Resolves to the sids a DC send skipped (closed channel), [] when sent,
  // or null when no state went out at all.
  const pushSyncState = async (targetSid, isProactive = false, options = {}) => {
    // Escalation pushes it carries (_sendEscalationPush): each is told how its
    // own transfer ended, and one that never gets as far is told so.
    const attempts = options.escalation || [];
    const notSent = (why, recipients = attempts) => {
      if (!recipients.length) return;
      _syncLog(`escalation push not sent: ${why}`);
      _onEscalationTransfer(recipients, null, false);
    };
    if (_checkpoint?.busy) return notSent('verified checkpoint in progress');
    if (_coreFatalError) return notSent('the core is dead'); // a dead host core cannot provide resync state
    // Host: capture state, compress, and send.
    if (_playerSlot !== 0 || !_syncEnabled) return notSent(_syncEnabled ? 'not the host' : 'resync is off');
    // An escalation push takes no lock: it goes straight onto its guests'
    // chains, so it waits only on transfers to its own guest, which its clock
    // follows (specs/escalation_push.qnt, CLOCK "chain"). Each chain sends one
    // transfer at a time, so nothing interleaves.
    const escalation = attempts.length > 0;
    const capturedPublication = options.capturedPublication;
    if (
      capturedPublication &&
      (!escalation ||
        targetSid ||
        options.transport === 'socket' ||
        !_recovery.ownsPublication(capturedPublication, attempts))
    )
      return null; // No unrelated recovery attempt is failed by an invalid lease.
    const deferIfHeld = () => {
      if (escalation) return notSent('another capture owns the match boundary');
      if (isProactive) return null;
      const key = targetSid ? _peers[targetSid]?.slot : 'room';
      return _deferMatchCapture(key, targetSid, () => pushSyncState(targetSid, isProactive, options));
    };
    if (!capturedPublication && _recovery.publication?.holding()) return deferIfHeld();
    // Proactive and explicit syncs use separate in-flight guards so that a
    // proactive push in progress never drops a sync-request from a reconnecting guest.
    if (!escalation && (isProactive ? _proactivePushInFlight : _pushingSyncState)) {
      if (!isProactive) {
        // Newest options kept: the newer dispatch's watches are the current
        // ones for the guests it covers. The numbers of the requests queued
        // before still go with it; duplicates need no extra completion waiter.
        const key = targetSid || '';
        const prev = _queuedSyncPushes.get(key);
        const entry = {
          options: prev
            ? { ...options, requestIds: { ...(prev.options.requestIds || {}), ...(options.requestIds || {}) } }
            : options,
          resolve: null,
        };
        if (prev) {
          prev.options = entry.options;
          return options.waitForResult === false ? null : prev.promise; // wire floods retain no waiter
        }
        _queuedSyncPushes.set(key, entry);
        _syncLog(`sync push for ${targetSid || 'all'} queued behind the one in flight`);
        entry.promise = new Promise((resolve) => (entry.resolve = resolve));
        return options.waitForResult === false ? null : entry.promise;
      }
      return;
    }
    if (!escalation) {
      if (isProactive) _proactivePushInFlight = true;
      else _pushingSyncState = true;
    }
    return _recoveryTransfers.run(
      attempts,
      async (admittedAttempts) => {
        // Physical admission is per recipient, including after logical reset.
        const attempts = admittedAttempts;

        const release = () => {
          if (escalation) return;
          if (isProactive) _proactivePushInFlight = false;
          else {
            _pushingSyncState = false;
            _runQueuedSyncPush();
          }
        };
        // Async Effect admission may finish after a fault acquired the fence.
        if (!capturedPublication && _recovery.publication?.holding()) {
          release();
          return deferIfHeld();
        }
        const gm = window.EJS_emulator?.gameManager;
        if (!gm) {
          notSent('no emulator', attempts);
          release();
          return null;
        }
        try {
          const replayRetry = options.replayRetry;
          if (replayRetry && (!replayRetry.current() || performance.now() >= replayRetry.deadlineAt)) return null;
          // Transfer admission can resume between replay slices, when the
          // live core still contains intermediate replay state.
          if (!capturedPublication && gm.Module?._kn_get_replay_depth?.() > 0) {
            _syncLog(`sync capture skipped: native replay active at frame ${_frameNum}`);
            options.onReplayActive?.();
            notSent('native replay is active', attempts);
            return null;
          }
          if (!_admitReconnectNativeCapture(options, gm.Module)) {
            notSent('protected reconnect input is not yet confirmed', attempts);
            return null;
          }
          const reconnectFence = _hostReconnectFenceVersion;
          const proofFor = options.reconnectDebt && options.pending?.via?.protected ? options.pending.id : 0;
          let currentState;
          // The hidden words and HLE state taken with it (_captureResyncExtras).
          let extras = null;
          const frame = capturedPublication?.frame ?? _frameNum;
          const reconnectFenceCurrent = () =>
            reconnectFence === _hostReconnectFenceVersion &&
            (!options.reconnectDebt ||
              (performance.now() < options.reconnectDebt.deadline &&
                options.reconnectDebt.request === options.pending));
          const mayDeliver = (t) =>
            reconnectFenceCurrent() &&
            (!replayRetry || replayRetry.current()) &&
            (!capturedPublication ||
              (_syncTargetCurrent(t) &&
                _recovery.publication.hasFor(capturedPublication, _ownedCaptureScope(t), performance.now())));
          // Taken now: a guest it goes to unconfirmed is watched from here, before
          // compression, since an input that differs while it compresses changes
          // this frame as much as one after the send (specs/sync_follow_up.qnt).
          // Any other guest it goes to gets a state that supersedes its watch.
          const watchFor = options.watchFor || [];
          // A watch superseded here stops being updated, so it is marked changed:
          // a follow-up still holding it goes out (the new state may never arrive).
          for (const [sid, w] of [..._followUpWatches]) {
            if ((!targetSid || targetSid === sid) && !watchFor.includes(sid)) {
              w.changed = true;
              _followUpWatches.delete(sid);
            }
          }
          // The delay this state ran under: an input labelled at most
          // frame - 1 - delay is in it (specs/sync_follow_up.qnt, DELAY_AWARE).
          const delay = watchFor.length
            ? window.KNCore.syncFollowUp.delayOfStateAt(frame, DELAY_FRAMES, _ranBeforeDelayChange)
            : DELAY_FRAMES;
          // A pending correction can still change a state taken between replays,
          // and the input behind it was fed before this watch. The watch starts
          // changed (specs/sync_follow_up.qnt, OWED_AT_TAKE).
          // A captured publication was sealed with none owed (capture-incident.ts).
          const owedMod = gm.Module;
          const owed =
            watchFor.length > 0 &&
            !capturedPublication &&
            window.KNCore.syncFollowUp.correctionOwed(
              owedMod?._kn_get_replay_depth?.() ?? -1,
              owedMod?._kn_peek_pending_rollback?.() ?? -1,
              false,
            );
          const captureWatches = new Map();
          const inputs =
            watchFor.length && !owed && !capturedPublication && _useCRollback && owedMod?._kn_get_frame?.() === frame
              ? _captureSentSnapshotInputs(frame, delay)
              : null;
          for (const sid of watchFor) {
            const watch = { frame, delay, changed: owed, delivered: false, inputs };
            _followUpWatches.set(sid, watch);
            captureWatches.set(sid, watch);
            _syncLog(
              `SYNC-FOLLOW-UP-WATCH target=${sid} frame=${frame} delay=${delay} owed=${owed ? 1 : 0}: sent unconfirmed`,
            );
          }
          // Who this state is for, on the connections they are on now: a reconnect
          // while it is compressed or queued drops it for that guest.
          const available = _syncTargetsFor(targetSid);
          const targets = mayDeliver ? available.filter(mayDeliver) : available;
          const socketTarget = targetSid
            ? { sid: targetSid, peer: _peers[targetSid], epoch: _syncQueueEpoch, gen: _syncQueueGen[targetSid] || 0 }
            : null;
          const mayPublish = (target) => {
            if (!mayDeliver(target)) return false;
            // Older cores without rollback observability conservatively start
            // watches as changed. They retain their existing follow-up path.
            if (!owedMod?._kn_get_replay_depth || !captureWatches.get(target.sid)?.changed) return true;
            _syncLog(`SYNC-CAPTURE-INVALIDATED target=${target.sid} frame=${frame} before handoff`);
            return false;
          };

          if (capturedPublication) {
            const target = targets[0];
            currentState =
              target &&
              _recovery.publication.bytesFor(capturedPublication, _ownedCaptureScope(target), performance.now());
            if (!currentState) return notSent('verified capture expired or lost its recipients', attempts);
            extras = options.capturedExtras || null;
          } else if (_hasKnSync) {
            // C-level: read state directly from g_dev — no getState(), no memory growth
            ensureSyncBuffer();
            const mod = gm.Module;
            const ps0 = performance.now();
            const bytesWritten = mod._kn_sync_read(_syncBufPtr, _syncBufSize);
            const ps1 = performance.now();
            if (bytesWritten === 0) {
              _syncLog('kn_sync_read returned 0');
              notSent('kn_sync_read returned 0', attempts);
              return null;
            }
            currentState = new Uint8Array(mod.HEAPU8.buffer, _syncBufPtr, bytesWritten).slice();
            extras = _captureResyncExtras(mod);
            _syncLog(
              `host kn_sync_read: ${Math.round(currentState.length / 1024)}KB, ${(ps1 - ps0).toFixed(1)}ms ` +
                `hle=${extras.hle?.length ?? 0} words=${extras.hiddenWords?.length ?? 0}`,
            );
            // Arm post-sync diagnostic burst on host too
            window._knPostSyncDiagFrames = 10;

            // Dump event queue on host for cross-peer comparison
            if (mod._kn_eventqueue_dump) {
              const eqBuf = mod._malloc(256);
              if (eqBuf) {
                const n = mod._kn_eventqueue_dump(eqBuf, 64);
                const u32 = mod.HEAPU32;
                const base = eqBuf >> 2;
                const count = u32[base];
                const compare = u32[base + 1];
                const cycle = u32[base + 2];
                const nextInt = u32[base + 3];
                const numEvents = u32[base + 4];
                const intNames = {
                  1: 'VI',
                  2: 'CMP',
                  4: 'CHK',
                  8: 'SI',
                  16: 'PI',
                  32: 'SPC',
                  64: 'AI',
                  128: 'SP',
                  256: 'DP',
                };
                const events = [];
                for (let i = 0; i < numEvents && 5 + i * 3 + 2 < n; i++) {
                  const idx = base + 5 + i * 3;
                  const type = u32[idx];
                  const abs = u32[idx + 1];
                  const rel = u32[idx + 2];
                  events.push(`${intNames[type] || type}@${rel}`);
                }
                _syncLog(
                  `EQ-HOST-SYNC f=${_frameNum} COUNT=${count} COMPARE=${compare} cycle=${cycle} next=${nextInt} events=[${events.join(',')}]`,
                );
                mod._free(eqBuf);
              }
            }
          } else {
            // Fallback: existing getState path
            const ps0 = performance.now();
            const raw = gm.getState();
            const ps1 = performance.now();
            currentState = raw instanceof Uint8Array ? raw.slice() : new Uint8Array(raw);
            _syncLog(
              `host getState (FALLBACK): ${Math.round(currentState.length / 1024)}KB, ${(ps1 - ps0).toFixed(1)}ms`,
            );
          }

          // Always a full state: the host sends no deltas (specs/escalation_push.qnt
          // sync_base). It kept one delta base for every guest, and any state sent
          // to one guest (an escalation push, the answer to one guest's request)
          // moved it, so the next delta to another guest was applied, without a
          // word, onto a base it never got. A guest still decodes a delta from an
          // older host.
          // Keep a locally confirmed history separate from a transport handoff.
          if (proofFor && currentState.length > 0) options.reconnectDebt.historyProven = true;
          const toCompress = currentState;

          // By target sid: the number of the request this state answers, if any.
          const requestIds = (!isProactive && options.requestIds) || {};
          if (options.transport === 'socket') {
            if (!targetSid || !_peers[targetSid]) {
              _syncLog(`socket sync send skipped: unknown target ${targetSid || 'null'}`);
              return notSent('unknown socket target', attempts);
            }
            const encoded = await compressAndEncode(toCompress);
            if (!_syncTargetCurrent(socketTarget) || !mayDeliver(socketTarget)) {
              _syncLog(`socket sync dropped: ${targetSid} reconnected or match ended since the state was taken`);
              notSent('the socket target changed', attempts);
              return options.reconnectDebt ? [targetSid] : [];
            }
            // The socket can drop while the state is compressed: not sent (a
            // follow-up retries within its bound, an answer is asked again).
            if (!socket?.connected) {
              _syncLog(`socket sync send skipped: the signaling socket is not connected (${targetSid})`);
              notSent('the signaling socket is not connected', attempts);
              return [targetSid];
            }
            const b64KB = Math.round(encoded.data.length / 1024);
            const wireKB = Math.round(encoded.compressedSize / 1024);
            if (encoded.data.length <= SOCKET_SYNC_B64_SOFT_LIMIT) {
              if (!mayPublish(socketTarget)) return [targetSid];
              _signalSocket.emit('data-message', {
                type: 'sync-state-socket',
                targetSid,
                senderSid: socket.id,
                frame,
                full: true,
                proactive: isProactive,
                reason: options.reason || 'socket-sync',
                rawSize: encoded.rawSize,
                compressedSize: encoded.compressedSize,
                data: encoded.data,
                // The request this answers; absent when it answers none.
                ...(requestIds[targetSid] ? { requestId: requestIds[targetSid] } : {}),
                ...(proofFor ? { reconnectProofFor: proofFor, reconnectMatch: KNState.matchId } : {}),
                // The hidden words and HLE state; absent when the core has neither.
                ..._resyncExtrasFields(extras),
              });
              _settleSentSnapshotInputs(targetSid, _peers[targetSid].slot, frame);
              // Handed over whole: a follow-up may be skipped if nothing
              // changed (specs/sync_follow_up.qnt, SOCKET_DELIVERED).
              const watch = _followUpWatches.get(targetSid);
              if (watch && watch.frame === frame) watch.delivered = true;
              _onEscalationTransfer(attempts, targetSid, true, frame);
              _syncLog(
                `socket sync sent to slot=${_peers[targetSid].slot}: full ` +
                  `${wireKB}KB gzip (${b64KB}KB b64) frame=${frame}`,
              );
            } else {
              _syncLog(
                `socket sync too large (${b64KB}KB b64 > ${Math.round(SOCKET_SYNC_B64_SOFT_LIMIT / 1024)}KB), falling back to DC chunks`,
              );
              return await sendSyncChunks(
                base64ToUint8(encoded.data),
                frame,
                targets,
                isProactive,
                requestIds,
                attempts,
                mayPublish,
                extras,
                !!options.reconnectDebt,
                reconnectFenceCurrent,
                proofFor,
              );
            }
          } else {
            const compressed = await compressState(toCompress);
            const sizeKB = Math.round(compressed.length / 1024);
            _syncLog(`full state: ${sizeKB}KB compressed`);
            return await sendSyncChunks(
              compressed,
              frame,
              targets,
              isProactive,
              requestIds,
              attempts,
              mayPublish,
              extras,
              !!options.reconnectDebt,
              reconnectFenceCurrent,
              proofFor,
            );
          }
          return [];
        } catch (err) {
          _syncLog(`sync capture/compress failed: ${err}`);
          notSent(`capture/compress failed: ${err}`, attempts);
          return null;
        } finally {
          release();
        }
      },
      (rejected) => notSent('a recovery transfer for this guest is still in flight', rejected),
    );
  };

  // Host: the guests a state is for, each with the connection it is on as the
  // state is taken: the match epoch, and the guest's _syncQueueGen, which
  // resetPeerState bumps on a reconnect. A transfer that comes up after
  // either changed is dropped (KNCore.syncSend.transferStillFor;
  // specs/tick_deadlines.qnt, aTransferQueuedBeforeAResetNeverReachesTheNewConnection):
  // its state and request id belong to a connection that is gone.
  const _syncTargetsFor = (targetSid) => {
    const entries = targetSid
      ? [[targetSid, _peers[targetSid]]]
      : Object.entries(_peers).filter(([, p]) => getActivePeers().includes(p));
    return entries
      .filter(([sid, peer]) => peer && !_isPeerPendingLateJoin(sid, peer))
      .map(([sid, peer]) => ({ sid, peer, epoch: _syncQueueEpoch, gen: _syncQueueGen[sid] || 0 }));
  };
  // Is the connection a transfer was taken for still the one there?
  const _syncTargetCurrent = (t) =>
    _peers[t.sid] === t.peer &&
    window.KNCore.syncSend.transferStillFor(t.epoch, t.gen, _syncQueueEpoch, _syncQueueGen[t.sid] || 0);

  // One state transfer at a time per guest: a paced transfer awaits between
  // chunks, and a second one on the same channel would interleave its
  // chunks. Each guest has a chain of its own, so a guest whose link is
  // congested never holds up another's transfer (a broadcast to several).
  // Resolves to the sids of targets that were skipped because their channel
  // wasn't open. The chains are _syncSendChains, by sid.
  const sendSyncChunks = async (
    compressed,
    frame,
    targets,
    isProactive = false,
    requestIds = {},
    attempts = [],
    mayDeliver,
    extras = null,
    requireSent = false,
    reconnectFenceCurrent,
    proofFor = 0,
  ) => {
    // A guest the state is not for (held as a late joiner, gone): its
    // escalation push does not go out. The others reach their guest's chain
    // now: from here their clock follows that chain (CLOCK "chain").
    if (attempts.length) targets = targets.filter((t) => attempts.some((a) => a.sid === t.sid && _recovery.current(a)));
    const covered = new Set(targets.map((t) => t.sid));
    for (const a of attempts) {
      if (!covered.has(a.sid)) {
        _onEscalationTransfer([a], a.sid, false);
        _recoveryTransfers.release([a], a.sid);
      } else _recovery.event(a, { type: 'enqueued', attempt: a.sequence, now: performance.now() });
    }
    const outcomes = await Promise.all(
      targets.map((t) => {
        const run = (_syncSendChains[t.sid] ?? Promise.resolve()).then(() => {
          // Recheck at execution, not just enqueue: reset/toggle-off may have
          // cancelled this actor while the previous transfer held the chain.
          if (attempts.length && !attempts.some((a) => a.sid === t.sid && _recovery.current(a))) return 'skipped';
          if (mayDeliver && !mayDeliver(t)) return 'skipped';
          // Once a transfer starts, drain its framing; cancellation invalidates
          // its actor outcome, not the physically in-flight channel operation.
          return _sendSyncChunksTo(
            t,
            compressed,
            frame,
            isProactive,
            requestIds,
            attempts.find((a) => a.sid === t.sid)?.wireId ?? 0,
            extras,
            reconnectFenceCurrent,
            proofFor,
          );
        });
        _syncSendChains[t.sid] = run.catch(() => {});
        // Each guest's outcome as its own chain settles, a failure included:
        // one guest's slow link or error never decides another's
        // (PER_TARGET). The transfer ending moves that chain.
        return run
          .then(
            (outcome) => outcome,
            (err) => {
              _syncLog(`sync send to ${t.sid} failed: ${err}`);
              return 'failed';
            },
          )
          .then((outcome) => {
            _syncChainMovedAt[t.sid] = performance.now();
            _onEscalationTransfer(attempts, t.sid, outcome === 'sent', frame);
            // Release this recipient independently of Promise.all: a slow
            // other guest must not block this one's retry. Ownership keeps
            // the broadcast's final cleanup from deleting that retry.
            _recoveryTransfers.release(attempts, t.sid);
            return outcome;
          });
      }),
    );
    _syncLog(
      `pushed full state frame ${frame} (${Math.round(compressed.length / 1024)}KB, ${Math.ceil(compressed.length / 64000)} chunks)`,
    );
    // A watched state counts as the guest's only once every chunk went out.
    targets.forEach((t, i) => {
      const w = _followUpWatches.get(t.sid);
      if (outcomes[i] === 'sent' && w && w.frame === frame) w.delivered = true;
    });
    if (requireSent && targets.length === 0) return null;
    return targets
      .filter((t, i) => (requireSent ? outcomes[i] !== 'sent' : outcomes[i] === 'skipped'))
      .map((t) => t.sid);
  };
  // Host: send compressed state/delta via DC in 64KB chunks, handed to the
  // channel one at a time (KNCore.syncSend, specs/tick_deadlines.qnt
  // `input_link`): the next goes only once less than SYNC_SEND_LOW_WATER
  // bytes are still waiting in the channel. The host's inputs share the
  // connection and queue behind whatever it has been given; handed a whole
  // state at once (two answers, 2.9 MB, in a two-player run) it left them
  // unsent for seconds, the guest gave up on the host at the peer-stale
  // deadline, ran past its prediction window, and the inputs then arrived
  // up to 83 frames deep (DEEP-MISPREDICT-SKIP).
  // How it ended, for one guest: 'sent', 'skipped' (no open channel, or it
  // closed with the guest still on it), 'dropped' (reconnected or the match
  // ended since the state was taken), 'busy' (a proactive push onto a
  // backed-up channel), 'stalled' or 'failed'.
  const _sendSyncChunksTo = async (
    t,
    compressed,
    frame,
    isProactive,
    requestIds,
    recoveryId = 0,
    extras = null,
    reconnectFenceCurrent,
    proofFor = 0,
  ) => {
    const CHUNK_SIZE = 64000;
    // The transfer starting moves its guest's chain.
    _syncChainMovedAt[t.sid] = performance.now();
    const numChunks = Math.ceil(compressed.length / CHUNK_SIZE);
    const target = t.peer;
    if (!_syncTargetCurrent(t)) {
      _syncLog(`sync send dropped: slot=${target.slot} reconnected or match ended since the state was taken`);
      return 'dropped';
    }
    // Always full (the third field): the host sends no deltas.
    const proofSuffix = proofFor ? ':' + proofFor : '';
    const header = `sync-start:${frame}:${numChunks}:1:${isProactive ? '1' : '0'}${proofSuffix}`;
    // The primary channel accepts input packets, not state headers/chunks.
    // Never report a state as delivered on a channel that cannot parse it
    // (specs/recovery_delivery.qnt primaryChannelTest).
    const dc = target.syncDc;
    if (!dc || dc.readyState !== 'open') {
      _syncLog(`sync send skipped: target slot=${target.slot} dc=${dc ? dc.readyState : 'null'}`);
      return 'skipped';
    }
    // Proactive flood prevention: if the DataChannel is already backed up
    // (e.g. host is many frames ahead after a guest reconnect), skip this
    // proactive push. A backed-up DC means the event loop is already saturated
    // with chunk-send microtasks — sending more would starve setInterval ticks
    // and prevent the stall hard-timeout from firing.
    if (isProactive && dc.bufferedAmount > 1024 * 1024) {
      _syncLog(
        `proactive push skipped: slot=${target.slot} bufferedAmount=${Math.round(dc.bufferedAmount / 1024)}KB — DC backed up`,
      );
      return 'busy';
    }
    try {
      // The request this answers, just ahead of the header on the same
      // ordered channel: a guest on an older version parses the header
      // strictly, and ignores a string it does not know.
      const answerFor = requestIds[t.sid] || 0;
      if (answerFor && !proofFor) dc.send(`sync-answer-id:${answerFor}`);
      dc.send(`sync-recovery-id:${recoveryId}`);
      // The hidden words and HLE state, for the state that follows.
      const extrasText = _resyncExtrasText(extras);
      if (extrasText) dc.send(extrasText);
      dc.send(header);
      // I1: each chunk waits at most SYNC_SEND_STALL_MS for room; then the
      // transfer is given up (the guest's chunk and request deadlines ask
      // again). A reconnect or the match ending stops it at once.
      const outcome = await window.KNCore.syncSend.sendPaced({
        count: numChunks,
        send: (i) => {
          dc.send(compressed.slice(i * CHUNK_SIZE, Math.min((i + 1) * CHUNK_SIZE, compressed.length)));
          _syncChainMovedAt[t.sid] = performance.now();
        },
        buffered: () => dc.bufferedAmount,
        open: () =>
          dc.readyState === 'open' && _syncTargetCurrent(t) && (!reconnectFenceCurrent || reconnectFenceCurrent()),
        lowWaterBytes: SYNC_SEND_LOW_WATER,
        pollMs: SYNC_SEND_POLL_MS,
        stallMs: SYNC_SEND_STALL_MS,
      });
      if (outcome === 'sent' && _syncTargetCurrent(t) && (!reconnectFenceCurrent || reconnectFenceCurrent())) {
        // The guest will be on `frame` once it loads this: its inputs from
        // before frame - delay are in the state, and it may never have made
        // them (specs/resync_inputs.qnt). Only once every chunk is handed
        // over: a transfer given up leaves the guest without the state, and
        // its late inputs from before that frame must still be fed
        // (specs/tick_deadlines.qnt, inputsAreSettledOnlyForADeliveredState).
        _settleSentSnapshotInputs(t.sid, target.slot, frame);
        _syncLog(`sync sent to slot=${target.slot}: header + ${numChunks} chunks`);
        return 'sent';
      }
      if (outcome === 'stalled') {
        _syncLog(
          `SYNC-SEND-STALLED slot=${target.slot} frame=${frame} — no room for a chunk in ` +
            `${SYNC_SEND_STALL_MS}ms (buffered=${dc.bufferedAmount}), transfer given up`,
        );
        return 'stalled';
      }
      if (!_syncTargetCurrent(t)) {
        _syncLog(`sync send stopped: slot=${target.slot} reconnected or match ended`);
        return 'dropped';
      }
      _syncLog(`sync send stopped: slot=${target.slot} channel closed`);
      return 'skipped';
    } catch (err) {
      _syncLog(`sync send failed to slot=${target.slot}: ${err}`);
      return 'failed';
    }
  };

  // The answer to the newest request is buffered: an older request's answer
  // finishing its decode later (one over the socket, one over the channel)
  // does not take its place (specs/resync_flow.qnt, theAwaitedAnswerIsNotLost).
  const _keepsAwaitedAnswer = (answerFor, frame) => {
    const keeps = window.KNCore.resyncRequest.keepsAwaitedAnswer(
      answerFor,
      _resyncRequestId,
      _pendingResyncState?.answerFor ?? -1,
    );
    if (!keeps) return false;
    _syncLog(
      `SYNC-LATE-ANSWER-IGNORED answerFor=${answerFor} frame=${frame} ` +
        `kept=${_pendingResyncState.frame} newest=${_resyncRequestId}`,
    );
    return true;
  };

  async function _handleDecodedSyncPayload({
    decompressed,
    frame,
    isFull,
    isProactive,
    wireSize,
    source,
    answerFor = 0,
    answerScope = null,
    proofFor = 0,
    recoveryId = 0,
    extras = null,
  }) {
    if (_checkpoint?.busy || frame < _checkpointFloor) return;
    if (!isFull || isProactive) proofFor = 0;
    // Recheck after async legacy XOR too: a newer recovery can finish while
    // an older ordinary/socket payload is still decoding. A strictly newer
    // ordinary frame remains useful; equal/older frames cannot erase its ACK.
    const supersededRecovery = () =>
      _checkpoint?.busy ||
      frame < _checkpointFloor ||
      (recoveryId
        ? !isFull || recoveryId <= _lastAppliedRecoveryId || recoveryId < (_pendingResyncState?.recoveryId ?? 0)
        : (_pendingResyncState?.recoveryId ?? 0) > 0 && frame <= _pendingResyncState.frame);
    if (supersededRecovery()) return;

    let fullBytes;
    if (isFull) {
      fullBytes = decompressed;
    } else {
      // Delta: XOR against _lastSyncState. Both host and guest cached this.
      if (!_lastSyncState || _lastSyncState.length !== decompressed.length) {
        _syncLog(
          `delta base missing or size mismatch: last=${_lastSyncState?.length} delta=${decompressed.length} — requesting full`,
        );
        _resyncRequestInFlight = false; // allow fresh request
        if (_runSubstate === RUN_AWAITING_RESYNC) _runSubstate = RUN_NORMAL;
        _clearSyncTarget();
        if (!_requestSocketFullResync('delta-base-missing')) {
          const hostPeer = Object.values(_peers).find((p) => p.slot === 0);
          const hostSyncDc = hostPeer?.syncDc?.readyState === 'open' ? hostPeer.syncDc : hostPeer?.dc;
          if (hostSyncDc?.readyState === 'open') {
            try {
              _sendResyncRequest(hostSyncDc, _beginResyncRequest(), 'sync-request-full');
            } catch (_) {
              _resyncRequestInFlight = false;
            }
          }
        }
        return;
      }
      const xorBase = _lastSyncState;
      const xorMainThread = (data, base) => {
        const len = base.length;
        const out = new Uint8Array(len);
        if (base.buffer && data.buffer && (base.byteOffset & 3) === 0 && (data.byteOffset & 3) === 0) {
          const len32 = len >>> 2;
          const b32 = new Uint32Array(base.buffer, base.byteOffset, len32);
          const d32 = new Uint32Array(data.buffer, data.byteOffset, len32);
          const o32 = new Uint32Array(out.buffer, 0, len32);
          for (let i = 0; i < len32; i++) o32[i] = b32[i] ^ d32[i];
          for (let i = len32 * 4; i < len; i++) out[i] = base[i] ^ data[i];
        } else {
          for (let i = 0; i < len; i++) out[i] = base[i] ^ data[i];
        }
        return out;
      };
      if (typeof _syncWorkerFailed !== 'undefined' && _syncWorkerFailed) {
        fullBytes = xorMainThread(decompressed, xorBase);
      } else {
        try {
          const xorResult = await workerPost({ type: 'xor', data: decompressed, base: xorBase }, { transfer: false });
          fullBytes = xorResult.data;
        } catch (err) {
          if (err?.name === 'AbortError') throw err;
          fullBytes = xorMainThread(decompressed, xorBase);
        }
      }
      if (typeof _lastSyncState !== 'undefined' && _lastSyncState === xorBase) {
        try {
          _lastSyncState = null;
        } catch (_) {}
      }
    }

    if (supersededRecovery() || (answerScope && !_reconnectAnswerScopeCurrent(answerScope))) return;

    if (isProactive) {
      // Proactive push: buffer for instant resync, don't apply yet.
      // Do NOT advance _lastSyncState — proactive states are independent of the
      // requested-sync delta chain. Advancing it here would desync delta bases
      // if any proactive packet is lost (e.g. during a network switch).
      _syncLog(`proactive state buffered: ${Math.round(wireSize / 1024)}KB wire, frame=${frame} source=${source}`);
    } else {
      // Its own answer ends the request that is out, so the next desync can
      // ask again. A state the host sent for its own reasons, or the answer
      // to a request given up on, does not (specs/resync_flow.qnt).
      const endsRequest = _endsResyncRequest(answerFor);
      if (endsRequest) _resyncRequestInFlight = false;
      else if (_resyncRequestInFlight) {
        _syncLog(`sync state is not the answer awaited: answerFor=${answerFor} newest=${_resyncRequestId}`);
      }
      // Discard if we already applied a state at or after this frame (e.g. proactive
      // fast-path already jumped us forward — applying an older explicit would roll back).
      if (frame < _lastAppliedSyncHostFrame || (frame === _lastAppliedSyncHostFrame && !recoveryId)) {
        _syncLog(`explicit sync discarded: stale frame=${frame} <= lastApplied=${_lastAppliedSyncHostFrame}`);
        // The guard belongs to the request that is out; the answer to an
        // older one does not end it.
        if (!_answersAnOlderRequest(answerFor)) _clearLifecycleResyncGuard('explicit sync stale');
        return;
      }
      if (_keepsAwaitedAnswer(answerFor, frame)) return;
      const held = _pendingResyncState;
      if (
        _readReconnectAnswer(held?.answerFor, held?.answerScope, held?.proofFor) &&
        !_readReconnectAnswer(answerFor, answerScope, proofFor)
      )
        return;
      _stageGuestRecovery({ bytes: fullBytes, frame, answerFor, answerScope, proofFor, recoveryId, extras });
      _syncLog(
        `resync ready (${isFull ? 'full' : 'delta'}, ${Math.round(wireSize / 1024)}KB wire, source=${source}, ` +
          `answerFor=${answerFor} newest=${_resyncRequestId} endsRequest=${endsRequest})`,
      );
    }
  }

  const handleSyncChunksComplete = async (ownsAssembly = () => true, answerScope = null, proofFor = 0) => {
    const decodeEpoch = _syncQueueEpoch;
    // Guest: reassemble chunks, decompress, reconstruct state, buffer for apply.
    const total = _syncChunks.reduce((a, c) => a + c.length, 0);
    const assembled = new Uint8Array(total);
    let offset = 0;
    for (const chunk of _syncChunks) {
      assembled.set(chunk, offset);
      offset += chunk.length;
    }
    _syncChunks = [];
    _syncChunksBytes = 0;
    _syncExpected = 0;
    const recoveryId = _syncRecoveryId;
    _syncRecoveryId = 0;
    const extras = _syncExtras;
    _syncExtras = null;
    const frame = _syncFrame;
    const isFull = _syncIsFull;
    const isProactive = _syncIsProactive;
    const answerFor = _syncAnswerFor;
    _syncAnswerFor = 0;

    try {
      await _decodingSyncAnswer(async () => {
        const decompressed = await decompressState(assembled);
        // Main-thread fallback cannot be canceled by terminating the worker.
        // Its old state must not enter a replacement channel or new match.
        if (decodeEpoch !== _syncQueueEpoch || !ownsAssembly()) return;
        await _handleDecodedSyncPayload({
          decompressed,
          frame,
          isFull,
          isProactive,
          wireSize: assembled.length,
          source: 'dc',
          recoveryId,
          answerFor,
          answerScope,
          proofFor,
          extras,
        });
      });
    } catch (err) {
      _syncLog(`sync decompress failed: ${err}`);
    }
  };

  // Catching up runs forward frames through the C engine, after a kn_sync
  // load that put the frame counter on the state's frame.
  const _canCatchUp = () => {
    const mod = window.EJS_emulator?.gameManager?.Module;
    return (
      _useCRollback &&
      _hasKnSync &&
      Number.isInteger(_playerSlot) &&
      !!mod?._kn_pre_tick &&
      !!mod?._kn_post_tick &&
      !!mod?._kn_get_frame
    );
  };

  // A host state from before this guest's frame (the answer to a "now"
  // request is the host's state from when it heard the request, and the
  // guest has played on): the frames from the state's up to the one the
  // guest was on run again, unseen and unheard, with the inputs both pages
  // already have, as fast as the emulator goes, instead of being played
  // again in sight at the game's pace while the host waits for this guest's
  // inputs (specs/resync_flow.qnt, CATCH_UP; KNCore.catchUp, proved).
  // The canvas keeps the frame it showed until the guest is back.
  //
  // Each frame is a forward step as in tick(): its inputs fed to the
  // engine, kn_pre_tick, the ring's inputs written to the controllers, the
  // emulator stepped, kn_post_tick. Every peer's input is fed again from
  // this page's record before its frame runs, so a gap longer than the
  // engine's 256-frame input ring runs on the real inputs and not on
  // predictions nothing would correct (the pages split after a 272-frame
  // rewind). An input not here is predicted where tick() would predict it:
  // within the rollback window of the frame the guest goes on from, or a
  // phantom peer's. A deeper hole is asked for and waited on, up to
  // CATCH_UP_HOLE_WAIT_MS; run unseen on a prediction, it could not be
  // rolled back once the input came. Past that wait normal ticks play the
  // rest, as they played all of it before.
  //
  // It runs in slices of at most CATCH_UP_SLICE_MS, one per tick (the first
  // in applySyncState), so the page keeps taking in messages and inputs
  // between them; each slice runs at least one frame or ends the catch-up,
  // so it ends within MAX_CATCH_UP_FRAMES ticks. A newer state waits for it
  // (_syncApplyReplayStep).
  const CATCH_UP_SLICE_MS = 50;
  // A hole deeper than the rollback window is asked for and waited on, this
  // long at most (I1); then normal ticks play the rest.
  const CATCH_UP_HOLE_WAIT_MS = 3000;

  const _startCatchUp = (mod, fromFrame, toFrame) => {
    if ((mod._kn_get_replay_depth?.() ?? 0) > 0 || (mod._kn_peek_pending_rollback?.() ?? -1) >= 0) {
      _syncLog(`SYNC-CATCH-UP skipped from=${fromFrame} of=${toFrame}: a rollback is pending`);
      return;
    }
    // The C log's lines so far (its replays of these frames among them) go
    // into the sync log before the catch-up's own, in the order they ran.
    _drainCDebugLog();
    _catchUpFrom = fromFrame;
    _catchUpTo = toFrame;
    _catchUpStartedAt = performance.now();
    // Its own digests for the frames run again describe the state replaced.
    window.KNDesync?.forgetFrom(fromFrame);
    _rbCheckBook?.forgetFrom(fromFrame);
    _catchUpWorkMs = 0;
    _catchUpSlices = 0;
    _catchUpSendsReliable = 0;
    _catchUpSendsUnreliable = 0;
    _catchUpWaits = 0;
    _setReplayFullHeadless(mod, true, 'catch-up');
    _setReplayRdpSkip(mod, true, 'catch-up');
    _setReplayAudioOutputSkip(mod, true, 'catch-up');
    _catchUpSlice(mod);
  };

  const _endCatchUp = (mod, stoppedAt = '') => {
    if (_catchUpTo < 0) return;
    _setReplayAudioOutputSkip(mod, false, 'catch-up');
    _setReplayRdpSkip(mod, false, 'catch-up');
    _setReplayFullHeadless(mod, false, 'catch-up');
    _syncLog(
      `SYNC-CATCH-UP from=${_catchUpFrom} to=${_frameNum} of=${_catchUpTo} frames=${_frameNum - _catchUpFrom} ` +
        `ms=${(performance.now() - _catchUpStartedAt).toFixed(1)} workMs=${_catchUpWorkMs.toFixed(1)} ` +
        `slices=${_catchUpSlices} waits=${_catchUpWaits} sentReliable=${_catchUpSendsReliable} ` +
        `sentUnreliable=${_catchUpSendsUnreliable} ` +
        `dcBuffered=${Math.max(-1, ...Object.values(_peers).map((p) => p.dc?.bufferedAmount ?? -1))} ` +
        `transport=${_rbTransport}${stoppedAt ? ` stopped: ${stoppedAt}` : ''}`,
    );
    _catchUpTo = -1;
    _catchUpFrom = -1;
    _catchUpHoleSince = 0;
  };

  // Returns how many frames it ran: none while it waits on a hole.
  const _catchUpSlice = (mod) => {
    if (_catchUpTo < 0) return;
    const t0 = performance.now();
    const remotePeers = [];
    for (const [sid, peer] of Object.entries(_peers)) {
      if (!Number.isInteger(peer.slot) || peer.slot === _playerSlot || _isPeerPendingLateJoin(sid, peer)) continue;
      remotePeers.push(peer);
    }
    let stoppedAt = '';
    while (_frameNum < _catchUpTo) {
      const f = _frameNum;
      const own = _localInputs[f];
      if (!own) {
        stoppedAt = `own input ${f} not here`;
        break;
      }
      const key = f - DELAY_FRAMES;
      if (key >= 0) {
        // An input not here is predicted, as in tick(), where a rollback can
        // still correct it once it comes: within the rollback window of the
        // frame the guest goes on from, or a phantom peer's. Deeper, it is
        // asked for and waited on (CATCH_UP_HOLE_WAIT_MS).
        const nearTheEnd = f >= _catchUpTo - KN_MAX_VISIBLE_ROLLBACK_DEPTH;
        const hole = remotePeers.find(
          (p) =>
            _remoteInputs[p.slot]?.[key] === undefined &&
            key >= _inputFloor(p.slot) &&
            !_peerPhantom[p.slot] &&
            !nearTheEnd,
        );
        if (hole) {
          const now = performance.now();
          if (!_catchUpHoleSince) {
            _catchUpHoleSince = now;
            _catchUpWaits++;
            // The first wait is logged; the rest are counted (waits=).
            if (_catchUpWaits === 1) _syncLog(`SYNC-CATCH-UP-WAIT f=${f} slot=${hole.slot} input=${key}`);
          }
          if (now - _catchUpHoleSince >= CATCH_UP_HOLE_WAIT_MS) {
            stoppedAt = `slot ${hole.slot} input ${key} not here after ${CATCH_UP_HOLE_WAIT_MS}ms`;
          } else {
            _askForMissingInputs(hole, Math.min(_catchUpTo - DELAY_FRAMES, key + RB_INPUT_ASK_MAX - 1), key);
          }
          break;
        }
        _catchUpHoleSince = 0;
        for (const p of remotePeers) {
          const input = _remoteInputs[p.slot]?.[key];
          if (input !== undefined) _feedCInput(mod, p.slot, key, input);
        }
      }
      // Nothing was pending when it began, and every input fed is one this
      // page had given the engine already, before a frame that applies it
      // ran: kn_pre_tick has no rollback to start, and anything else is
      // logged and left to normal ticks.
      const step = mod._kn_pre_tick(own.buttons, own.lx, own.ly, own.cx, own.cy, -1);
      if (step !== 0) {
        stoppedAt = `kn_pre_tick returned ${step}`;
        break;
      }
      _frameNum = mod._kn_get_frame();
      KNState.frameNum = _frameNum;
      const catchUpApplied = _writeRingInputs(mod, _frameNum - DELAY_FRAMES);
      // Every frame it runs, what it applied: a frame run again here
      // replaces what NORMAL-INPUT-TR said of it.
      if (RB_TRUE_ROLLBACK && key >= 0) {
        let line = `CATCH-UP-INPUT-TR f=${_frameNum} apply=${key} L${_playerSlot}@${key}[${catchUpApplied.buttons},${catchUpApplied.lx},${catchUpApplied.ly}]`;
        for (let s = 0; s < rb_numPlayers; s++) {
          if (s === _playerSlot) continue;
          const inp = _rbGetInput(mod, s, key);
          line += ` R${s}@${key}[${inp.buttons},${inp.lx},${inp.ly}]`;
        }
        _syncLog(line);
      }
      if (mod._kn_reset_audio) {
        mod._kn_reset_audio();
        _resetAudioCallsSinceRb++;
      }
      _syncRNGSeed(mod, _frameNum);
      if (!_runStepOneFrame('catch-up')) {
        stoppedAt = 'step did not run';
        break;
      }
      _syncRNGSeed(mod, _frameNum);
      _frameNum = mod._kn_post_tick();
      KNState.frameNum = _frameNum;
      if (performance.now() - t0 >= CATCH_UP_SLICE_MS) break;
    }
    _catchUpWorkMs += performance.now() - t0;
    _catchUpSlices++;
    if (stoppedAt || _frameNum >= _catchUpTo) _endCatchUp(mod, stoppedAt);
  };

  const _syncStateCanInstall = ({ bytes, frame, recoveryId, answerFor = 0, answerScope = null, proofFor = 0 }) => {
    if (_checkpoint?.busy || frame < _checkpointFloor) return false;
    // A same-match warning may arrive after a full state was buffered.
    // Unverified is terminal for this match: do not change native state
    // or settle inputs from even a previously valid protected answer.
    if (_hostMatchUnverified()) {
      _syncLog(`SYNC-STATE-HELD recovery unverified frame=${frame}`);
      return false;
    }
    if (!_guestAllowsReconnectState(answerFor, answerScope, proofFor)) return false;
    if (recoveryId && recoveryId <= _lastAppliedRecoveryId) return false;
    if (!window.EJS_emulator?.gameManager) return false;
    if (_hasKnSync) {
      ensureSyncBuffer();
      if (!_syncBufPtr) {
        _syncLog(`FATAL: sync buffer allocation failed`);
        return false;
      }
      if (bytes.length > _syncBufSize) {
        _syncLog(`FATAL: state (${bytes.length}) exceeds buffer (${_syncBufSize})`);
        return false;
      }
    }
    return true;
  };

  const applySyncState = (
    bytes,
    frame,
    fromProactive = false,
    recoveryId = 0,
    extras = null,
    answerFor = 0,
    answerScope = null,
    proofFor = 0,
    replaceReplay = false,
  ) => {
    // Guest: hot-swap emulator state at a clean frame boundary.
    // Called from tick() when _pendingResyncState is set — ensures loadState()
    // never fires mid-tick or mid-input-processing. The kn_sync path moves
    // _frameNum to the state's frame (see below); the loadState fallback
    // keeps it where it is.
    const gm = window.EJS_emulator.gameManager;
    const frameBeforeApply = _frameNum;

    if (_hasKnSync) {
      // C-level write: copy into WASM buffer, call kn_sync_write
      const mod = gm.Module;
      mod.HEAPU8.set(bytes, _syncBufPtr);
      const lt0 = performance.now();
      let result;
      try {
        result = mod._kn_sync_write(_syncBufPtr, bytes.length);
      } catch (error) {
        // A native trap may have already mutated live state.
        _handleCoreFatal('kn-sync-write', error);
        return;
      }
      const lt1 = performance.now();

      if (result !== 0) {
        _syncLog(`kn_sync_write failed: ${result} (bytes=${bytes.length} ptr=${_syncBufPtr})`);
        return;
      }
      // Native rejection occurs before writing emulator state. An accepted
      // state supersedes replay before kn_set_frame commits the timeline.
      if (replaceReplay) mod._kn_clear_replay_state?.();
      // The rest of the host's state, in the same step, before any frame runs.
      _checkpoint?.invalidate();
      _applyResyncExtras(mod, extras, 'resync');

      // kn_sync_write calls invalidate_cached_code_hacktarux which clears
      // mupen64plus's cached interpreter blocks. Without re-capturing the
      // rAF runner, the next stepOneFrame dispatches into a stale block
      // and throws WASM RuntimeError. The fallback gm.loadState branch
      // below does this explicitly; the kn-sync branch was missing it.
      recaptureManualRunner(mod, 'kn-sync-write');

      _resyncCount++;
      _consecutiveResyncs++;
      _syncLog(`kn_sync_write: ${Math.round(bytes.length / 1024)}KB, ${(lt1 - lt0).toFixed(1)}ms`);
      // Arm post-sync diagnostic burst on every sync application
      window._knPostSyncDiagFrames = 10;

      // Dump event queue state after sync for cross-peer comparison
      if (mod._kn_eventqueue_dump) {
        const eqBuf = mod._malloc(256);
        if (eqBuf) {
          const n = mod._kn_eventqueue_dump(eqBuf, 64);
          const u32 = mod.HEAPU32;
          const base = eqBuf >> 2;
          const count = u32[base];
          const compare = u32[base + 1];
          const cycle = u32[base + 2];
          const nextInt = u32[base + 3];
          const numEvents = u32[base + 4];
          const intNames = {
            1: 'VI',
            2: 'CMP',
            4: 'CHK',
            8: 'SI',
            16: 'PI',
            32: 'SPC',
            64: 'AI',
            128: 'SP',
            256: 'DP',
          };
          const events = [];
          for (let i = 0; i < numEvents && 5 + i * 3 + 2 < n; i++) {
            const idx = base + 5 + i * 3;
            const type = u32[idx];
            const abs = u32[idx + 1];
            const rel = u32[idx + 2];
            events.push(`${intNames[type] || type}@${rel}`);
          }
          _syncLog(
            `EQ-POST-SYNC f=${_frameNum} COUNT=${count} COMPARE=${compare} cycle=${cycle} next=${nextInt} events=[${events.join(',')}]`,
          );
          mod._free(eqBuf);
        }
      }

      // The loaded state is at the host's `frame`, so the counter must be
      // too, whatever the gap. Without this the guest keeps its old _frameNum
      // under the host's state and applies each frame's inputs to the wrong
      // frame. Small gaps used to keep the old counter, a permanent desync
      // one frame off; a state ahead of the guest is now held in tick() until
      // the guest reaches it, so a forward gap only lands here after that
      // hold timed out. Backward gaps replay frames whose inputs were sent.
      // kn_set_frame is called on every load, the frame changed or not: it
      // also tells the C engine that the live state is not the one it saved
      // last, so the frame is saved again before it runs. Called only on a
      // change, a state for a frame kn_pre_tick had saved and not run (a
      // pacing hold, a step that emulated nothing) left the page's own copy
      // in the ring (specs/ring_after_resync.qnt, savedFrameDidNotRunTest).
      // Pending replay either finished or was cleared after the native write,
      // so it cannot block this frame commit.
      if (frame != null && mod._kn_set_frame) {
        const oldFrame = _frameNum;
        mod._kn_set_frame(frame);
        const cFrame = mod._kn_get_frame?.();
        if (cFrame !== undefined && cFrame !== frame) {
          // The state was loaded but the native timeline refused to move.
          // Continuing would run it under the wrong frame; do not claim a
          // successful recovery or let this tick advance the inconsistent core.
          _syncLog(`SYNC-FRAME-MISMATCH js=${frame} c=${cFrame} — kn_set_frame refused`);
          _handleCoreFatal('sync-frame', new Error(`Native frame ${cFrame} refused sync frame ${frame}`));
          return;
        }
        _frameNum = frame;
        KNState.frameNum = frame;
        if (oldFrame !== frame) {
          _resetStrictMenuResends();
          _syncLog(`sync frame reset: ${oldFrame} → ${frame}`);
          // Arm post-sync diagnostic burst: log full state hash for 10 frames
          window._knPostSyncDiagFrames = 10;
        }
      }
    } else {
      // Fallback: existing loadState path
      if (replaceReplay) gm.Module?._kn_clear_replay_state?.();
      const lt0 = performance.now();
      gm.loadState(bytes);
      const lt1 = performance.now();

      // Re-capture rAF runner (loadState may invalidate _pendingRunner)
      const mod = gm.Module;
      mod.pauseMainLoop();
      mod.resumeMainLoop();

      // loadState may trigger WASM memory growth, detaching HEAPU8.buffer.
      if (mod.updateMemoryViews) {
        mod.updateMemoryViews();
      } else if (mod._emscripten_notify_memory_growth) {
        mod._emscripten_notify_memory_growth(0);
      }

      _resyncCount++;
      _consecutiveResyncs++;
      _syncLog(`loadState: ${Math.round(bytes.length / 1024)}KB, ${(lt1 - lt0).toFixed(1)}ms`);
    }

    if (frame != null) _trainingCapture?.rewind(frame);
    else _trainingCapture?.pause();
    const timelineAligned = frame != null && _frameNum === frame;
    if (!timelineAligned || !_hasKnSync || !gm.Module?._kn_set_frame) _lateJoinBootContinuation = null;
    if (timelineAligned) {
      _lastAppliedRecoveryId = Math.max(_lastAppliedRecoveryId, recoveryId);
      _settleInputsAtResync(gm.Module, frame, recoveryId);
      _finishReconnectAnswer(answerFor, answerScope, _hasKnSync && !!gm.Module?._kn_set_frame, proofFor);
      // The host's state carries the frames a removed player's cut changed:
      // a re-run still owed from before it is not run.
      if (_cutRerun) {
        _syncLog(`ROSTER-CUT-RERUN from=${_cutRerun.from}: replaced by the host's state of f=${frame}`);
        _cutRerun = null;
      }
      if (_hasKnSync && gm.Module?._kn_set_frame) _finishLateJoinOriginalWaitAtSync(frame);
    }
    // A state from before this guest's frame: the frames up to it run again
    // (_startCatchUp; the first slice runs here). One too far back was not
    // applied (tick(), SYNC-TOO-OLD-DROPPED).
    if (
      timelineAligned &&
      _canCatchUp() &&
      window.KNCore.catchUp.catchUpStep(frame, frameBeforeApply, MAX_CATCH_UP_FRAMES) === 'catchUp'
    ) {
      _startCatchUp(gm.Module, frame, frameBeforeApply);
    }

    // Purge stale remote inputs above the frame this guest goes on from: the
    // state's, or the one it caught up to (after the catch-up, which runs on
    // them). The host's real inputs are keyed in the host's frame numbering,
    // which the state we just loaded uses too, so they stay valid. A boot sync
    // that rewinds the guest (151 -> 134) would otherwise delete host inputs
    // it already received; the host doesn't resend them, so the guest stalls
    // on the gap until the peer is marked phantom and the match desyncs. Only
    // fabricated placeholders (KNShared.ZERO_INPUT) from the host are
    // dropped. This only holds when the guest's counter matched the host's
    // sync frame; the loadState fallback doesn't realign it, so it keeps the
    // plain purge.
    // A catch-up still running goes on to its target on these inputs.
    const keepThrough = Math.max(_frameNum, _catchUpTo) + DELAY_FRAMES;
    for (const [slot, inputs] of Object.entries(_remoteInputs)) {
      if (!inputs) continue;
      const fromHost = timelineAligned && slot === '0';
      for (const f of Object.keys(inputs)) {
        if (parseInt(f, 10) <= keepThrough) continue;
        if (fromHost && inputs[f] !== KNShared.ZERO_INPUT) continue;
        delete inputs[f];
      }
    }

    _syncMismatchStreak = 0;
    _lastAppliedSyncHostFrame = frame; // discard any explicit state older than this
    if (_lateJoinLostHost) {
      // The host's state is applied: the late joiner is where the host is.
      _lateJoinLostHost = false;
      _lateJoinLostHostAsks = 0;
      _syncLog(`late-join: a host state is applied at frame ${frame}; the lost-host resync is done`);
    }
    // Any host state applied is the resync a "now" request owed.
    _owedResync = false;
    _owedResyncAsksAgain = 0;
    _lastResyncTime = performance.now(); // restart cooldown from application time, not request time
    // Reset frame pacing after resync — the guest may be behind the host and needs
    // to catch up without PACING-THROTTLE fighting the recovery. Clear the EMA smoothing
    // so pacing starts fresh from the new synchronized state.
    _frameAdvantage = 0;
    _frameAdvRaw = 0;
    if (_runSubstate === RUN_PACING) _runSubstate = RUN_NORMAL;
    _pacingThrottleStartAt = 0;
    _pacingCapsCount = 0;
    _pacingCapsFrames = 0;
    _pacingMaxAdv = 0;
    _pacingAdvSum = 0;
    _pacingAdvCount = 0;
    const now = performance.now();
    if (_resumeInputGuardUntil > now + EJS_RESUME_INPUT_GUARD_MS) {
      _resumeInputGuardUntil = now + EJS_RESUME_INPUT_GUARD_MS;
      _releaseLocalFocusInput();
      _syncLog(`resume input guard shortened after sync apply (${EJS_RESUME_INPUT_GUARD_MS}ms)`);
    }
    _clearLifecycleResyncGuard('sync apply');
    const syncMsg = `sync #${_resyncCount} applied (frame ${frame} -> ${_frameNum}, next in ${_syncCheckInterval}f)`;
    _syncLog(syncMsg);
    if (now - _lastResyncToastTime > 5000) {
      _lastResyncToastTime = now;
      _config?.onSyncStatus?.('Desync corrected');
    }
  };

  // -- Init / Stop API -------------------------------------------------------

  let _config = null;
  let _trainingCapture = null;
  const _pauseTrainingCapture = () => _trainingCapture?.pause();

  const init = (config) => {
    _sessionId++; // invalidate stale timers from previous session
    _startedAt = performance.now();
    _startWaitRttLogged = false;
    _clearStartWaitRttTimer();
    _resetInputAudit();
    _deadbandStick.reset();
    _config = config;
    _rngPatched = false;
    _rdramBase = _rngSeed = 0;
    _savedGame = _pendingSave = null;
    _saveDue = 0;
    _saveWriting = false;
    socket = config.socket;
    _playerSlot = config.playerSlot;
    _ownPlayerId = typeof config.persistentId === 'string' ? config.persistentId : '';
    _isSpectator = config.isSpectator;
    if (config.trainingAuthorization && config.matchId && !config.lockstep && !_demoMode) {
      _trainingCapture = window.KNCore.play.createInputTrainingCapture({
        socket,
        matchId: config.matchId,
        build: () => window._knCoreHash || '',
        engine: () => ({ maxFrames: _rbRollbackMax, trueRollback: _localRollbackCaps().trueRollback }),
        authorization: config.trainingAuthorization,
        epoch: () => crypto.randomUUID().replaceAll('-', ''),
        now: () => performance.now(),
        checkHistory: RB_CHECK_HISTORY_FRAMES,
      });
      socket.on('disconnect', _pauseTrainingCapture);
    }

    // Apply pre-game options
    _syncEnabled = config.resyncEnabled !== false; // default: true
    _lateJoin = !!config.lateJoin;
    // Before the delay is worked out: lockstep sizes it to the whole trip.
    _predictionsPaused = !!config.lockstep;
    if (_predictionsPaused) _syncLog('LOCKSTEP mode: predictions off for the match');

    window._playerSlot = _playerSlot;
    window._isSpectator = _isSpectator;

    // Register socket listeners
    socket.on('users-updated', onUsersUpdated);
    socket.on('webrtc-signal', onWebRTCSignal);
    socket.on('data-message', onDataMessage);

    // A guest in the start: its deadline on the host runs from now.
    _armHostAnswerDeadline(STARTUP_HOST_ANSWER_DEADLINE_MS, 'the start');

    // Process current peers immediately
    if (config.initialPlayers) {
      onUsersUpdated(config.initialPlayers);
    }

    const syntheticSlots = Array.isArray(config.syntheticSlots) ? config.syntheticSlots : [];
    for (const slot of syntheticSlots) ensureSyntheticPeer(slot);

    // Now that initial roster is populated, start polling for the WASM
    // controller-mask export so we can write the real mask before retro_run
    // executes its first frame. Spectators don't run an emulator.
    if (!_isSpectator) _scheduleEarlyControllerMask();

    // Solo mode: no other players — start game sequence directly
    const otherPlayers = config.initialPlayers
      ? Object.values(config.initialPlayers.players || {}).filter((p) => p.socketId !== socket.id)
      : [];
    if (otherPlayers.length === 0 && _playerSlot === 0) {
      _syncLog('solo mode — no peers, starting game sequence');
      _rttComplete = true; // no peers to measure RTT with
      startGameSequence();
    }

    // Connection timeout warning (guarded by session ID to avoid firing
    // stale messages on quick restart)
    const initSid = _sessionId;
    setTimeout(() => {
      if (initSid !== _sessionId) return;
      if (_phase < PHASE_GAME_STARTED && _config) {
        const peerCount = Object.keys(_peers).length;
        if (peerCount === 0 && _playerSlot !== 0) {
          setStatus('No peer connection — check network');
        } else if (peerCount > 0) {
          const anyOpen = Object.values(_peers).some((p) => p.ready);
          const retrying = Object.values(_peers).some((p) => p._startupConnectTimer || p.startupReconnecting);
          if (!anyOpen && !retrying) setStatus('Peer found but data channel not open');
        }
      }
    }, 15000);
    // startGameSequence() is triggered from ch.onopen (or solo mode above)
  };

  const stop = () => {
    if (_trainingCapture) {
      socket?.off('disconnect', _pauseTrainingCapture);
      _trainingCapture.stop();
      _trainingCapture = null;
    }
    _stopCanvasCadence();
    clearLateJoinReadyRetry();
    _savedGame = _pendingSave = null;
    _droppedThisMatch = new Set();
    _droppedByHost = false;
    // Before the final log flush, so its log line reaches the server.
    _clearHostInitialStateWait();
    _restoreLocalSaveFile();
    // The final flush covers anything a pending critical flush would send.
    clearTimeout(_criticalFlushTimer);
    _criticalFlushTimer = null;
    _flushSyncLog({ final: true });
    _resetInputAudit();
    _cachedMatchId = null;
    _cachedRoom = null;
    _cachedUploadToken = null;
    _socketFlushFails = 0;
    _syncLogAckedSeq = -1;
    if (_flushInterval) {
      clearInterval(_flushInterval);
      _flushInterval = null;
    }
    if (_earlyFlushTimeout) {
      clearTimeout(_earlyFlushTimeout);
      _earlyFlushTimeout = null;
    }
    // Drop the unload/hidden flush listeners so their closure (which retains
    // _drainCDebugLog, _buildFlushPayload, _flushViaHttp) can be GC'd between
    // game cycles.
    if (window._knFlushUnloadHandler) {
      window.removeEventListener('pagehide', window._knFlushUnloadHandler);
      window._knFlushUnloadHandler = null;
    }
    if (_unloadVisChangeHandler) {
      document.removeEventListener('visibilitychange', _unloadVisChangeHandler);
      _unloadVisChangeHandler = null;
    }
    // RB-CHECK values of this run, filed and received.
    _rbCheckClear();
    // KNDesync owns its own setInterval heartbeat — without an explicit stop
    // it keeps firing across game cycles and retains module + digest caches.
    if (window.KNDesync && typeof window.KNDesync.stop === 'function') {
      window.KNDesync.stop();
    }
    _qualityWindow = null;
    _lastQuality = null;
    _startTime = 0;
    DELAY_FRAMES = DEFAULT_DELAY_FRAMES;
    _ranBeforeDelayChange = -1;
    _predictionsPaused = false;
    _lockstepWaitFrame = -1;
    _lockstepWaitAt.clear();
    _rbInputStallFrame = -1;
    _rbInputStallAt.clear();
    _hudRollbackEvents = 0;
    _predictedKnownCount = 0;
    _hudRollbackDepthSamples = [];
    _hudEventTimestamps = [];
    _rttSamples = [];
    _rttMedian = 0;
    _rttComplete = false;
    _rttPeersComplete = 0;
    _rttPeersTotal = 0;
    _clearStartWaitRttTimer();

    // Stop lockstep tick loop
    stopSync();

    // Close all peer connections and clear reconnect timers
    for (const [sid, p] of Object.entries(_peers)) {
      detachSpectatorMedia(p);
      clearStartupConnectWatchdog(p);
      clearPeerReconnectTimers(p);
      if (p.dc)
        try {
          p.dc.close();
        } catch (_) {}
      if (p.syncDc)
        try {
          p.syncDc.close();
        } catch (_) {}
      if (p.pc)
        try {
          p.pc.close();
        } catch (_) {}
    }
    // Signal all reconnecting states cleared before nulling config
    if (_config?.onReconnecting) {
      try {
        _config.onReconnecting(null, false);
      } catch (_) {}
    }
    _peers = {};
    KNState.peers = _peers;

    // Restore all overridden browser APIs (rAF, performance.now, getGamepads)
    APISandbox.restoreAll();
    _manualMode = false;
    _pendingRunner = null;

    // Reset lockstep state
    _remoteInputs = {};
    _resetInputMaps();
    _peerInputStarted = {};
    _activeRoster = null;
    _lastControllerPresentMask = -1;
    _lastControllerPresentMaskModule = null;
    _maskSchedule.stop();
    _maskMatchScheduled = true;
    _maskAnnouncedFrame = -1;
    _lastBroadcastRosterFrame = -1;
    _menuStartBarrierReleased = false;
    _menuStartLocalReady = false;
    _menuStartLocalScene = 0;
    _menuStartReleaseAt = 0;
    _menuStartReadyPeers = {};
    _menuStartReadyLastBroadcast = 0;
    _rbTransport = 'reliable';
    _localInputs = {};
    _frameNum = 0;
    _funnelMilestoneSent = false;
    KNState.frameNum = 0;
    _lateJoin = false;
    _phase = PHASE_IDLE;
    _delayShadow?.clear();
    _networkQualityShadow?.clear();
    _runSubstate = RUN_NORMAL;
    window._knPreventRetroArchVisibilityPause = false;
    if (window._knSyncLog === _syncLog) window._knSyncLog = null;
    _awaitingLateJoinState = false;
    _lateJoinWait?.cancel();
    _lateJoinWait = null;
    _isApplyingLateJoinState = false;
    _lateJoinReadyHandled.clear();
    _lateJoinServing.clear();
    _lateJoinStateSent.clear();
    _lateJoinPausedAt = null;
    _clearLateJoinGuestPause();
    _lateJoinLostHost = false;
    _lateJoinLostHostAsks = 0;
    _owedResync = false;
    _owedResyncAsksAgain = 0;
    _pendingLateJoinReadySids.clear();
    _pendingLateJoinPeerSids.clear();
    _pendingLateJoinPeerSlots.clear();
    _leftOutOfStart.clear();
    for (const sid of [..._leftOutKeptOpen.keys()]) _endKeptOpen(sid);
    _stopUnreachableReports();
    _endHostAnswerDeadline(false);
    _endStartLoadWait(false);
    _endHostStateRetry();
    _clearStartSteps();
    _startCohortSlots = null;
    _clearLateJoinInputRoster();
    _lateJoinActivatedAtFrame = {};
    _lateJoinInputBootstrapUntilFrame = -1;
    _lateJoinSeededInputFrames = {};
    _joinHold = null;
    _cacheAttempted = false;
    _lockstepReadyPeers = {};
    _guestStateBytes = null;
    _guestStateKind = 'savestate';
    _lockstepStartStateKind = 'savestate';
    _guestStateHiddenWords = null;
    _guestStateAudioFifo = null;
    _guestStateHle = null;
    _guestStateSaveRam = null;
    _guestStateCapturedLocally = false;
    _knownPlayers = {};
    _lastRemoteFrame = -1;
    _lastRemoteFramePerSlot = {};
    _peerLastAdvanceTime = {};
    _peerPhantom = {};
    _inputLateLogTime = {};
    _frameAdvantage = 0;
    _frameAdvRaw = 0;
    if (_runSubstate === RUN_PACING) _runSubstate = RUN_NORMAL;
    _pacingThrottleStartAt = 0;
    _pacingCapsCount = 0;
    _pacingCapsFrames = 0;
    _pacingMaxAdv = 0;
    _pacingAdvSum = 0;
    _pacingAdvCount = 0;
    _resyncCount = 0;
    _consecutiveResyncs = 0;
    _syncCheckInterval = _syncBaseInterval;
    _syncChunks = [];
    _syncChunksBytes = 0;
    _syncExpected = 0;
    _replayStepsThisRollback = 0;
    _replayOriginalDepth = 0;
    _lastReplayRemaining = 0;
    _syncExtras = null;
    if (_syncChunkTimeoutTimer) {
      clearTimeout(_syncChunkTimeoutTimer);
      _syncChunkTimeoutTimer = null;
    }
    _rearmSyncChunkDeadline = null;
    _syncChunkSessionId++;
    _syncLastChunkProgressLogAt = 0;
    _pushingSyncState = false;
    for (const entry of _queuedSyncPushes.values()) entry.resolve?.(null);
    _queuedSyncPushes.clear();
    _proactivePushInFlight = false;
    _pendingResyncState = null;
    _cancelGuestRecoveryClock();
    _lifecycleResyncPending = false;
    _lifecycleResyncStartedAt = 0;
    _resumeInputGuardUntil = 0;
    if (_runSubstate === RUN_AWAITING_RESYNC) _runSubstate = RUN_NORMAL;
    _awaitingResyncAt = 0;
    _clearSyncTarget();
    _scheduledSyncRequests = [];
    _cancelScheduledSyncClock();
    _followUpWatches.clear();
    _directAnswerNewest.clear();
    _syncQueueEpoch++;
    // Each transfer still on a chain sees the new epoch and stops.
    _syncSendChains = {};
    _syncChainMovedAt = {};
    _lastResyncTime = 0;
    _heldKeys.clear();
    _p1KeyMap = null;
    KNShared.teardownKeyTracking();
    if (_romWaitInterval) {
      clearInterval(_romWaitInterval);
      _romWaitInterval = null;
    }
    if (_syncWorker) {
      _syncWorker.terminate();
      _syncWorker = null;
    }
    _syncWorkerFailed = false;
    _lastSyncState = null;
    if (_syncWorkerUrl) {
      URL.revokeObjectURL(_syncWorkerUrl);
      _syncWorkerUrl = null;
    }
    // The worker is terminated: physical work has ceased, so reject every
    // waiter and let its Effect finalizer release its own reservation.
    const cancelledWork = _syncWorkerCallbacks;
    _syncWorkerCallbacks = {};
    for (const cb of Object.values(cancelledWork)) cb({ cancelled: true });
    _syncLogRing.clear();

    // Clean up audio (delegated to kn-audio.js)
    _audio?.cleanup(!!_warmReturnMatch);
    clearTimeout(_warmAudioExpiry);
    const retainedAudio = window._kn_preloadedAudioCtx;
    if (_warmReturnMatch && retainedAudio) {
      _warmAudioExpiry = setTimeout(() => {
        if (window._kn_preloadedAudioCtx === retainedAudio) {
          delete window._kn_preloadedAudioCtx;
          retainedAudio.close().catch(() => {});
        }
      }, 120000);
    }

    // Restore window.AudioContext if our gesture-handler hijack is still
    // installed. Otherwise a `new AC(...)` call between matches (e.g.,
    // play.js _preloadAudioCtx via acceptRomSharing) returns the stale
    // _ejsCtx at the device's native rate (48000 on iPhone), which then
    // leaks into the next match as _kn_preloadedAudioCtx and shifts pitch.
    if (_acHijackRestore) {
      if (window.AudioContext === _acHijackRestore.hijack) {
        window.AudioContext = _acHijackRestore.real;
      }
      if (window.webkitAudioContext === _acHijackRestore.hijack) {
        window.webkitAudioContext = _acHijackRestore.realWebkit;
      }
      _acHijackRestore = null;
    }

    // Clean up spectator stream
    stopSpectatorCapture();
    if (_guestVideo) {
      _guestVideo.srcObject = null;
      const streamOverlay = document.getElementById('stream-overlay');
      if (streamOverlay) streamOverlay.remove();
      else if (_guestVideo.parentNode) _guestVideo.parentNode.removeChild(_guestVideo);
      _guestVideo = null;
      const gameDiv = _config?.gameElement || document.getElementById('game');
      if (gameDiv) gameDiv.style.display = '';
    }

    // Remove socket listeners
    if (socket) {
      socket.off('users-updated', onUsersUpdated);
      socket.off('webrtc-signal', onWebRTCSignal);
      socket.off('data-message', onDataMessage);
    }

    _onExtraDataChannel = null;
    _onUnhandledMessage = null;

    // Clean up gesture audio element
    if (window._kn_gestureAudioEl) {
      window._kn_gestureAudioEl.pause();
      window._kn_gestureAudioEl.srcObject = null;
      window._kn_gestureAudioEl = null;
    }
    window._kn_gestureAudioDest = null;

    // Clean up custom virtual gamepad
    window._kn_ejsTouchDisabled = false;
    if (window.VirtualGamepad) {
      VirtualGamepad.destroy();
    }
    for (const ck in KNState.touchInput) {
      if (KNState.touchInput.hasOwnProperty(ck)) delete KNState.touchInput[ck];
    }

    // Dismiss gesture prompt if still showing
    const gp = document.getElementById('gesture-prompt');
    if (gp) gp.classList.add('hidden');
    // Drop the gesture-prompt listeners if the user never tapped (the
    // onPromptClick path's manual removes never run otherwise).
    if (_bootGestureAbort) {
      _bootGestureAbort.abort();
      _bootGestureAbort = null;
    }

    // Restore original console.log
    if (_originalConsoleLog) {
      console.log = _originalConsoleLog;
      _originalConsoleLog = null;
    }

    // Clear debug log between sessions
    _debugLog.length = 0;

    // Clear boot/CSS sync flags & rollback check caches so Match 2 starts clean (M2).
    window._knBootSyncDone = undefined;
    window._rbPendingChecks = {};
    window._rbPendingGameChecks = {};
    window._rbPendingBlocks = {};
    window._rbPendingRegions = {};
    window._rbPendingSubHashes = {};
    window._rbLocalGameHashes = {};
    window._rbLocalBlocks = {};
    window._rbLocalTaint = {};
    window._rbLocalRegions = {};
    window._rbLocalSubHashes = {};
    window._stateDriftCount = 0;
    window._knLastGpCssFrame = 0;
    window._knPostSyncDiagFrames = 0;
    window._knLastCInputAlignFrame = undefined;
    window._knLastSoloPretickFrame = undefined;
    window._knLastCPhantomReleaseFrame = undefined;

    _config = null;
  };

  const _medianSample = (samples) => {
    const sorted = (samples || []).filter((s) => Number.isFinite(s)).sort((a, b) => a - b);
    return sorted.length > 0 ? sorted[Math.floor(sorted.length / 2)] : null;
  };

  const _hudPingMs = () => {
    const peers = getActivePeers();
    const syntheticPeer = peers.find((p) => p.synthetic === true && p.rttSamples?.length > 0);
    if (syntheticPeer) return _medianSample(syntheticPeer.rttSamples);
    return _medianSample(peers.flatMap((p) => p.rttSamples ?? []));
  };

  const _currentStallMs = (now) => {
    const starts = [
      _stallStart,
      ..._rbInputStallAt.values(),
      _rollbackStallStart,
      _pacingThrottleStartAt,
      _awaitingResyncAt,
    ].filter((t) => Number.isFinite(t) && t > 0);
    return starts.length > 0 ? Math.max(0, now - Math.min(...starts)) : 0;
  };

  const _pruneHudEvents = (now) => {
    while (_hudEventTimestamps.length > 0 && now - _hudEventTimestamps[0] > HUD_EVENT_WINDOW_MS) {
      _hudEventTimestamps.shift();
    }
  };

  const NetplayRollbackApi = {
    hostGameConnected,
    matchSaveCore: {
      capture: _captureMatchCore,
      install: (snapshot, frame) =>
        _writeCheckpointCore({ ...snapshot, frame }, false) && _installMatchRam(snapshot.sram, false),
      release: () => {
        _restoreLocalSaveFile();
        if (_syncBufPtr && _syncBufferOwner === _checkpointMod()) _syncBufferOwner?._free?.(_syncBufPtr);
        _syncBufPtr = 0;
        _syncBufferOwner = null;
      },
    },
    init,
    stop: (options = {}) => {
      _warmReturnMatch =
        options.keepAudioForMatch === _config?.matchId && _phase === PHASE_RUNNING ? options.keepAudioForMatch : null;
      stop();
    },
    markMatchRecoveryUnverified: (matchId) => _setHostMatchUnverified(matchId, 'room recovery unverified'),
    exportSyncLog,
    flushSyncLog: _flushSyncLog,
    _startSpectatorStream: startSpectatorStream, // test hook
    onExtraDataChannel: (cb) => {
      _onExtraDataChannel = cb;
    },
    onUnhandledMessage: (cb) => {
      _onUnhandledMessage = cb;
    },
    getPeerConnection: (sid) => {
      const p = _peers[sid];
      return p ? p.pc : null;
    },
    setSyncEnabled: (on) => {
      _syncEnabled = !!on;
      if (!_syncEnabled) _recovery.resetAll();
    },
    isSyncEnabled: () => _syncEnabled,
    setSyncInterval: (frames) => {
      _syncBaseInterval = _syncCheckInterval = Math.max(10, frames);
    },
    // Synthetic-peer RTT seeding for the demo: pre-populates peer.rttSamples
    // BEFORE injectRemoteInput starts firing, so the match-start delay
    // negotiation at checkAllLockstepReady sees a non-empty sample buffer
    // and can compute an RTT-tuned delay (see _delayFromRttSamples). Without this, demo runs always fall back
    // to DEFAULT_DELAY_FRAMES=2 regardless of the simulated network, so
    // ?fakePeerJitter / KNFakePeer.setNetwork never affect the delay budget
    // and rollback-rate is artificially high. Production peers fill their
    // own rttSamples from real WebRTC pings; this only affects demo.
    seedSyntheticRtt: ({ slot, rttMs, latencyMs, jitterMs = 0, sampleCount = 22 } = {}) => {
      const peer = ensureSyntheticPeer(slot);
      if (!peer) return false;
      // Accept rttMs (preferred) or legacy latencyMs (one-way, doubled).
      // peer.rttSamples is consumed by _delayFromRttSamples at lockstep-ready,
      // which expects RTT, so we store RTT values directly.
      const baseRtt = rttMs != null ? Math.max(0, Number(rttMs) || 0) : Math.max(0, Number(latencyMs) || 0) * 2;
      const jitter = Math.max(0, Number(jitterMs) || 0);
      const samples = [];
      for (let i = 0; i < sampleCount; i++) {
        // Uniform jitter ±jitterMs around baseRtt (matches what real ping
        // distributions look like in the IQR-filtered formula).
        samples.push(baseRtt + (Math.random() * 2 - 1) * jitter);
      }
      peer._rttSamples = samples.slice();
      peer.rttSamples = samples.slice().sort((a, b) => a - b);
      // Demo slider raises/lowers RTT mid-match — re-run delay negotiation
      // against the new samples so DELAY_FRAMES tracks the slider instead of
      // staying pinned at whatever was negotiated at game start. No-op
      // before lockstep-ready handshake completes (peers list empty).
      _recomputeDelay();
      return true;
    },
    injectRemoteInput: ({ slot, frame, input, ackFrame = -1, redundantFrames = null, observedRttMs = 0 } = {}) => {
      const peer = ensureSyntheticPeer(slot);
      if (!peer) return false;
      const inputFrame = Number(frame);
      if (!Number.isFinite(inputFrame)) return false;
      const syntheticInput = {
        buttons: input?.buttons ?? 0,
        lx: input?.lx ?? 0,
        ly: input?.ly ?? 0,
        cx: input?.cx ?? 0,
        cy: input?.cy ?? 0,
      };
      const sid = _syntheticSidForSlot(peer.slot);
      const packet = KNShared.encodeInput(inputFrame, syntheticInput, ackFrame, redundantFrames).buffer;
      // The fake-peer scheduler must keep inputFrame near _frameNum so the
      // real seam's OOR guard accepts it and the C engine sees normal packets.
      const injected = _processInputPacket(sid, peer, packet);
      _recordSyntheticRtt(peer, observedRttMs);
      return !!injected;
    },
    setPredictionsPaused: (on) => {
      const next = !!on;
      const changed = _predictionsPaused !== next;
      if (changed) _syncLog(`predictions ${next ? 'paused' : 'resumed'}`);
      _predictionsPaused = next;
      // Re-tune delay using the new mode's formula. Lockstep needs the
      // whole trip covered; rollback absorbs RB_ROLLBACK_BUDGET_FRAMES. Without
      // this, toggling rollback→lockstep at high RTT leaves DELAY_FRAMES
      // pinned at rollback's lower value, the HUD reports the wrong
      // delay, and the JS-level lockstep stall waits for inputs that
      // can't arrive within the rollback-sized window — visible as
      // periodic stalls.
      //
      // Earlier removal cited cyclical pauses with auto-compare's 6s
      // flip cadence. Two reasons that no longer applies:
      // (1) auto-compare is now opt-out via ?autoCompare=0, which the
      //     demo defaults to off, AND
      // (2) the C engine now has _kn_set_delay_frames (called inside
      //     _recomputeDelay) so JS-side delay changes DO reach C —
      //     the mismatch that caused the cyclical pauses is gone.
      if (changed) _recomputeDelay();
      return _predictionsPaused;
    },
    isPredictionsPaused: () => _predictionsPaused,
    // Per-player extra input delay (see _applyExtraInputDelay). Local choice;
    // peers stay in sync whatever value each player picks.
    setExtraInputDelay: (n) => {
      const v = Number.isFinite(n) ? Math.max(0, Math.min(EXTRA_INPUT_DELAY_MAX, Math.trunc(n))) : 0;
      if (v !== _extraInputDelay) _syncLog(`extra input delay ${_extraInputDelay} -> ${v}`);
      _extraInputDelay = v;
      return _extraInputDelay;
    },
    getExtraInputDelay: () => _extraInputDelay,
    // Demo: freeze DELAY_FRAMES during autopilot so the recompute path
    // (slider changes, predictions toggle) doesn't shift fixed-frame
    // scripted button presses out of their press windows. Re-enable
    // after _finishAutopilot — and recompute once so the post-autopilot
    // delay matches the now-current slider value.
    setDelayRetuneEnabled: (on) => {
      const next = !!on;
      const wasEnabled = _delayRetuneEnabled;
      _delayRetuneEnabled = next;
      if (next && !wasEnabled) _recomputeDelay();
      return _delayRetuneEnabled;
    },
    // Demo/UI pause: gates the per-frame tick callback without unwinding any
    // engine state. While paused the setInterval keeps firing but tick() is
    // skipped, so the emulator does not advance. Resume picks up cleanly.
    pauseTick: () => {
      if (!_externalTickPaused) {
        _externalTickPaused = true;
        _networkQualityShadow?.clear();
        window.VirtualGamepad?.clearBufferedButtons();
        // Reset the deadline so we don't try to "catch up" on the lost time.
        _tickNextAt = performance.now() + TICK_TARGET_MS;
        _syncLog('external tick paused');
      }
      return _externalTickPaused;
    },
    resumeTick: () => {
      if (_externalTickPaused) {
        _externalTickPaused = false;
        _tickNextAt = performance.now() + TICK_TARGET_MS;
        _syncLog('external tick resumed');
      }
      return _externalTickPaused;
    },
    isTickPaused: () => _externalTickPaused,
    acceptsTouchButtonTaps: () =>
      _phase === PHASE_RUNNING &&
      !_externalTickPaused &&
      !_menuStartBarrierPending() &&
      !_lateJoinBootstrapSuppressesLocalInput() &&
      !_resumeSuppressesLocalInput(performance.now()) &&
      !_joinHoldsOwnInputNow(),
    refreshKeyMap: KNShared.refreshKeyMap,
    setDemoMode: (on) => {
      const next = !!on;
      const changed = _demoMode !== next;
      if (changed) _syncLog(`demo mode ${next ? 'enabled' : 'disabled'} (pacing throttle ${next ? 'OFF' : 'ON'})`);
      _demoMode = next;
      // Recompute the controller-present mask immediately. Demo mode flips
      // whether synthetic peers count as "plugged in" controllers, so the
      // mask must be re-applied or P2's port stays disconnected.
      if (changed) {
        // While the match runs the change is this page's alone: it takes
        // effect at the next frame not yet run, so a replay of an earlier
        // frame keeps the mask it ran with.
        if (_maskSchedule.active()) {
          const mask = _activeRoster ? _rosterControllerMask([..._activeRoster]) : _controllerPresentMask();
          if (mask) _maskSchedule.fileLocal(mask);
        }
        // Bust the cache so _applyControllerPresentMask doesn't early-return.
        _lastControllerPresentMask = -1;
        _applyControllerPresentMask('demo-mode-toggle');
      }
      return _demoMode;
    },
    isDemoMode: () => _demoMode,
    getGameplayQuality: _gameplayQuality,
    ...(_isLocalDev && { startGameplayQualityWindow: _startQualityWindow }),
    resetCanvasCadence: _resetCanvasCadence,
    getCanvasCadence: () => _canvasCadence?.summary() ?? null,
    getHudCounters: () => {
      const now = performance.now();
      _pruneHudEvents(now);
      const eventsPerSec = _hudEventTimestamps.length / (HUD_EVENT_WINDOW_MS / 1000);
      const avgDepth =
        _hudRollbackDepthSamples.length === 0
          ? 0
          : _hudRollbackDepthSamples.reduce((a, b) => a + b, 0) / _hudRollbackDepthSamples.length;
      const tickMod = window.EJS_emulator?.gameManager?.Module;
      return {
        // Frames run on a prediction nothing will correct (PREDICTED-KNOWN).
        predictedKnown: _predictedKnownCount,
        pingMs: _hudPingMs(),
        predictionsPaused: _predictionsPaused,
        predictionState: _predictionsPaused ? 'LOCKSTEP' : 'PREDICT',
        stallMs: _currentStallMs(now),
        rollbackEventsPerSec: eventsPerSec,
        rollbackEventsTotal: _hudRollbackEvents,
        avgRollbackDepth: avgDepth,
        totalMispredicts: tickMod?._kn_get_prediction_count?.() ?? 0,
        correctPredictions: tickMod?._kn_get_correct_predictions?.() ?? 0,
        maxDepth: tickMod?._kn_get_max_depth?.() ?? 0,
        failedRollbacks: tickMod?._kn_get_failed_rollbacks?.() ?? 0,
        currentFrame: _frameNum,
        delay: DELAY_FRAMES,
        extraDelay: _extraInputDelay,
        isCRollback: _useCRollback,
        fps: _fpsCurrent,
      };
    },
    getInfo: () => {
      const peers = getActivePeers();
      // Use latest per-peer RTT samples (updated after reconnects) rather than
      // frozen global _rttSamples which only accumulates at game start
      const allRtts = peers.flatMap((p) => p.rttSamples ?? []);
      allRtts.sort((a, b) => a - b);
      const rtt = allRtts.length > 0 ? allRtts[Math.floor(allRtts.length / 2)] : null;
      const peerInfo = peers.map((peer) => ({
        slot: peer.slot,
        rtt: peer.rttSamples?.length > 0 ? peer.rttSamples[Math.floor(peer.rttSamples.length / 2)] : null,
        delayValue: peer.delayValue || null,
      }));
      let rollbackInfo = null;
      if (_useCRollback) {
        const m = window.EJS_emulator?.gameManager?.Module;
        if (m?._kn_get_rollback_count) {
          rollbackInfo = {
            rollbacks: m._kn_get_rollback_count(),
            predictions: m._kn_get_prediction_count(),
            correct: m._kn_get_correct_predictions(),
            maxDepth: m._kn_get_max_depth(),
          };
        }
      }
      return {
        fps: _fpsCurrent,
        frameDelay: DELAY_FRAMES,
        ping: rtt,
        playerCount: peers.length + 1,
        frame: _frameNum,
        running: _phase === PHASE_RUNNING,
        state: _computeState(),
        mode: _modeName(),
        syncEnabled: _syncEnabled,
        resyncCount: _resyncCount,
        rollback: rollbackInfo,
        peers: peerInfo,
      };
    },
    getDebugState: () => ({
      state: _computeState(),
      activeRoster: _activeRoster ? [..._activeRoster] : null,
      controllerMasks: _maskSchedule.active() ? _maskSchedule.describe() : null,
      pendingLateJoinSlots: [..._pendingLateJoinPeerSlots],
      pendingLateJoinSids: [..._pendingLateJoinPeerSids],
      lateJoinActivationFrames: { ..._lateJoinActivatedAtFrame },
      lateJoinInputBootstrapUntilFrame: _lateJoinInputBootstrapUntilFrame,
      inputPeerSlots: getInputPeers().map((p) => p.slot),
      running: _phase === PHASE_RUNNING,
      frameNum: _frameNum,
      playerSlot: _playerSlot,
      peerCount: Object.keys(_peers).length,
      runSubstate: _runSubstate,
      lateJoin: _lateJoin,
      awaitingLateJoinState: _awaitingLateJoinState,
      heldKeyCodes: [..._heldKeys],
      localInputNow: readLocalInput(),
      menuStartBarrierReleased: _menuStartBarrierReleased,
      peersDetail: Object.fromEntries(
        Object.entries(_peers).map(([sid, p]) => [
          sid,
          {
            slot: p.slot,
            dc: p.dc?.readyState || 'none',
            rbDc: p.rbDc?.readyState || 'none',
            pc: p.pc?.connectionState || 'none',
            lastFrameFromPeer: p.lastFrameFromPeer ?? -1,
            lastAckFromPeer: p.lastAckFromPeer ?? -1,
            inputStarted: !!_peerInputStarted[p.slot],
          },
        ]),
      ),
      remoteLatest: Object.fromEntries(
        Object.entries(_remoteInputs).map(([slot, frames]) => {
          const keys = Object.keys(frames || {})
            .map((f) => Number(f))
            .filter((f) => Number.isFinite(f));
          const latestFrame = keys.length ? Math.max(...keys) : -1;
          const latest = latestFrame >= 0 ? frames[latestFrame] : null;
          return [slot, { latestFrame, latest }];
        }),
      ),
    }),
    getDebugLog: () => _debugLog.slice(),
    _getPeers: () => _peers,
    dumpLogs: () => {
      if (socket?.connected) {
        const info = {
          slot: _playerSlot,
          frame: _frameNum,
          running: _phase === PHASE_RUNNING,
          syncEnabled: _syncEnabled,
          resyncCount: _resyncCount,
          peerCount: Object.keys(_peers).length,
          ua: navigator.userAgent,
        };
        socket.emit('debug-logs', { info, logs: _debugLog });
        _syncLog(`dumped ${_debugLog.length} log entries to server`);
      }
    },
    // C-level rollback diagnostics
    selfTest: () => {
      if (!_isLocalDev) return 'available on localhost only';
      // Self-test requires retro_run from C which doesn't work in ASYNC mode.
      // Use pure lockstep determinism verification instead.
      return 'not available (ASYNC mode — use lockstep hash check)';
    },
    getRollbackStats: () => {
      const m = window.EJS_emulator?.gameManager?.Module;
      if (!m?._kn_get_rollback_count) return null;
      return {
        rollbacks: m._kn_get_rollback_count(),
        predictions: m._kn_get_prediction_count(),
        correctPredictions: m._kn_get_correct_predictions(),
        maxDepth: m._kn_get_max_depth(),
        frame: m._kn_get_frame(),
        debugLog: m._kn_get_debug_log && m.UTF8ToString ? m.UTF8ToString(m._kn_get_debug_log()) : null,
      };
    },
    isCRollback: () => _useCRollback,
    isInGameplay: () => _inGameplay,
    getSceneStatus: _readSmashSceneStatus,
    // Read-only view of one aligned RDRAM word, for game-aware tooling (the
    // demo's menu autopilot). `addr` is an N64 virtual (0x80xxxxxx) or
    // physical address. Returns the big-endian word as the game sees it, or
    // null when RDRAM isn't mapped yet or the address is out of range.
    readRdram32: (addr) => {
      try {
        const mod = window.EJS_emulator?.gameManager?.Module;
        if (!mod?.HEAPU32) return null;
        const base = _getRdramBase(mod);
        const phys = (addr >>> 0) & 0x1fffffff;
        if (!base || phys >= 0x800000) return null;
        return mod.HEAPU32[(base + (phys & ~3)) >> 2] >>> 0;
      } catch (_) {
        return null;
      }
    },
    // Precise in-match check. Currently uses the well-known Smash Remix
    // semantics (scene 22 + status 1). For SSB64 this is unverified — the
    // demo's HUD now shows raw scene/status so we can confirm the actual
    // in-match values empirically.
    isInMatch: () => {
      const s = NetplayRollbackApi.getSceneStatus();
      return s.ready && s.scene === 22 && s.status === 1;
    },
    // Inclusive: true when in the battle scene including the in-game pause
    // menu (status 2) and unpause animation (status 3). Demo UI uses this
    // so a player pressing START doesn't trip the match-end transition
    // (RTT slider sweeps to 0, "Match ended" status, post-match overlay,
    // auto-compare stop) — pause is still the same match. Strict isInMatch
    // is the right gate for fake-peer's random-input injection: during
    // status=2 the pause menu accepts any controller's buttons, so P2
    // random presses navigate the menu and immediately unpause. SSB64
    // status enum: 0=Wait, 1=Go, 2=Pause, 3=Unpause, 5=End. See
    // lib/ssb-decomp-re/src/sc/scdef.h SCBattleGameStatus.
    isInMatchOrPaused: () => {
      const s = NetplayRollbackApi.getSceneStatus();
      return s.ready && s.scene === 22 && (s.status === 1 || s.status === 2 || s.status === 3);
    },
  };

  // The product-facing engine name is NetplayRollback. NetplayLockstep is a
  // temporary compat alias for cached client tabs and tests that haven't been
  // updated yet — remove after cached tabs churn out (1-2 weeks post-deploy).
  window.NetplayRollback = NetplayRollbackApi;
  window.NetplayLockstep = NetplayRollbackApi;

  // Global console helpers
  if (_isLocalDev) {
    window.knSelfTest = () => window.NetplayRollback?.selfTest?.() ?? 'not available';
    window.knRollbackStats = () => window.NetplayRollback?.getRollbackStats?.() ?? 'not available';
  }
  if (_networkQualityShadow) {
    window.knNetworkQualityShadow = (enabled) => {
      if (typeof enabled === 'boolean') _networkQualityShadow.setEnabled(enabled);
      return _networkQualityShadow.read();
    };
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) _networkQualityShadow.clear();
    });
    window.addEventListener('pagehide', () => _networkQualityShadow.setEnabled(false));
  }
  if (_delayShadow) {
    window.knDelayShadow = (enabled) => {
      if (typeof enabled === 'boolean') _delayShadow.setEnabled(enabled);
      return _delayShadow.read();
    };
    window.addEventListener('pagehide', () => _delayShadow.setEnabled(false));
  }
})();
