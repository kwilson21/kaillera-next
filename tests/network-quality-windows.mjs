import { POST_RECOVERY_MIN_FRAMES, SETTLED_AFTER_FRAMES } from './frozen-recovery.mjs';

const AUTO_DELAY = /rollback delay: .* mode=rollback budget=4f -> (\d+)f$/;
const REPLAY_START = /^C-REPLAY start: depth=(\d+) /;
const REPLAY_BUDGET = 4;
const VISIBLE_REPLAY_LIMIT = 7;

function delta(before, after) {
  return Number.isFinite(before) && Number.isFinite(after) && after >= before ? after - before : null;
}

function replayDepthP95(depths) {
  depths.sort((a, b) => a - b);
  return depths[Math.ceil(depths.length * 0.95) - 1] ?? 0;
}

// Report directional message counts and boundary skew together. Queued messages
// crossing either boundary can affect the value even when no message is lost.
export function compareFastDelivery(host, guest) {
  if (
    ![host, guest].every(
      (peer) =>
        peer &&
        Number.isSafeInteger(peer.sent) &&
        peer.sent > 0 &&
        Number.isSafeInteger(peer.received) &&
        peer.received >= 0 &&
        Number.isFinite(peer.startMs) &&
        Number.isFinite(peer.endMs) &&
        peer.endMs > peer.startMs &&
        Number.isFinite(peer.startReadMs) &&
        Number.isFinite(peer.endReadMs) &&
        peer.endReadMs > peer.startReadMs,
    )
  )
    return null;
  return {
    startSkewMs: Math.abs(host.startMs - guest.startMs),
    endSkewMs: Math.abs(host.endMs - guest.endMs),
    startReadSkewMs: Math.abs(host.startReadMs - guest.startReadMs),
    endReadSkewMs: Math.abs(host.endReadMs - guest.endReadMs),
    hostToGuest: { sent: host.sent, received: guest.received },
    guestToHost: { sent: guest.sent, received: host.received },
  };
}

// Both boundaries use the page's monotonic clock. A later engine outcome
// may label a window, but cannot become part of its observation.
export function networkQualityWindow(peer) {
  const { midpoint, end, start } = peer.networkBaseline ?? {};
  if (!midpoint || !peer.fpsWindowEnd || midpoint.at >= peer.fpsWindowEnd.t) return null;
  const observationMs = midpoint.at - peer.fpsWindowStart.t;
  const outcomeMs = peer.fpsWindowEnd.t - midpoint.at;
  const ticks = peer.networkBaseline.outcomeTicks ?? [];
  const log = peer.sync.split('\n');
  const observationDepths = [];
  const depths = [];
  let stallTimeouts = 0;
  let observationStallTimeout = false;
  let autoDelayFrames = null;
  for (const line of log) {
    const [, time, , message = ''] = line.split('\t', 4);
    const at = Number(time);
    const stallTimeout = message.startsWith('RB-INPUT-STALL-TIMEOUT ');
    if (at < midpoint.at && autoDelayFrames === null) {
      const delay = AUTO_DELAY.exec(message);
      if (delay) autoDelayFrames = Number(delay[1]);
    }
    if (!(at >= peer.fpsWindowStart.t && at < peer.fpsWindowEnd.t)) continue;
    const replay = REPLAY_START.exec(message);
    if (at < midpoint.at) {
      if (replay) observationDepths.push(Number(replay[1]));
      if (stallTimeout) observationStallTimeout = true;
      continue;
    }
    if (replay) depths.push(Number(replay[1]));
    if (stallTimeout) stallTimeouts++;
  }
  const forwardTicks = ticks.filter((tick) => tick.path === 'normal');
  const forwardTimes = [midpoint.at, ...forwardTicks.map((tick) => tick.at), peer.fpsWindowEnd.t];
  const stepTimes = forwardTicks
    .map((tick) => tick.step)
    .filter(Number.isFinite)
    .sort((a, b) => a - b);
  const outcomes = {
    forwardFps: ((peer.fpsWindowEnd.f - midpoint.frame) * 1000) / outcomeMs,
    forwardGapMaxMs: Math.max(...forwardTimes.slice(1).map((at, index) => at - forwardTimes[index])),
    normalStepMedianMs: stepTimes[Math.ceil(stepTimes.length / 2) - 1] ?? null,
    durationMs: outcomeMs,
    ticks: ticks.length,
    replayDepthP95: replayDepthP95(depths),
    replayEvents: depths.length,
    stallTicks: ticks.filter((tick) => tick.path === 'stall').length,
    stallTimeouts,
    resyncs: delta(midpoint.snapshot.resyncs, end.resyncs),
    failedRollbacks: delta(midpoint.snapshot.failedRollbacks, end.failedRollbacks),
  };
  if (
    observationMs <= 0 ||
    !midpoint.timingCoverage ||
    !ticks.length ||
    !peer.networkBaseline.outcomeCovered ||
    Number(log[0]?.split('\t')[1]) > midpoint.at ||
    outcomes.resyncs === null ||
    outcomes.failedRollbacks === null
  )
    return null;
  const observationFrames = delta(peer.fpsWindowStart.f, midpoint.frame);
  const observationCanUsePacing =
    observationFrames !== null &&
    !observationStallTimeout &&
    Number(log[0]?.split('\t')[1]) <= peer.fpsWindowStart.t &&
    delta(start.resyncs, midpoint.snapshot.resyncs) === 0 &&
    delta(start.failedRollbacks, midpoint.snapshot.failedRollbacks) === 0;
  return {
    observation: {
      durationMs: observationMs,
      forwardFps: observationCanUsePacing ? (observationFrames * 1000) / observationMs : null,
      replayDepthP95: observationCanUsePacing ? replayDepthP95(observationDepths) : null,
      rtt: start.rtt,
      ...(midpoint.relayPath && { iceRttMs: midpoint.relayPath.iceRttMs }),
      ...(midpoint.fastFrameGaps !== undefined && { fastFrameGaps: midpoint.fastFrameGaps }),
      arrivalGaps: midpoint.arrivalGaps,
      normalStepP95Ms: midpoint.normalStepP95Ms,
      timingCoverage: midpoint.timingCoverage,
      autoDelayFrames,
    },
    outcome: outcomes,
  };
}

// Operational lab labels at a fixed delay. The stall threshold requires
// more than one sampled tick and at least 1% of the outcome window.
export function outcomeGrade(window, deviceControl) {
  if (!window || deviceControl) return null;
  const { outcome } = window;
  if (outcome.stallTimeouts || outcome.resyncs) return 'Unstable';
  const pacingLost =
    outcome.forwardFps < 30 &&
    outcome.forwardGapMaxMs >= (VISIBLE_REPLAY_LIMIT * 1000) / 60 &&
    outcome.normalStepMedianMs !== null &&
    outcome.normalStepMedianMs < 1000 / 60;
  if (
    outcome.failedRollbacks ||
    pacingLost ||
    outcome.stallTicks >= Math.max(2, Math.ceil(outcome.ticks / 100)) ||
    outcome.replayDepthP95 > VISIBLE_REPLAY_LIMIT
  )
    return 'Poor';
  if (Number.isFinite(outcome.forwardFps) && !Number.isFinite(outcome.normalStepMedianMs)) return null;
  if (outcome.replayDepthP95 > REPLAY_BUDGET) return 'Fair';
  if (outcome.replayDepthP95 > 1) return 'Good';
  return 'Excellent';
}

export function reconnectQualityReference(report, battleFrom, hostHashes, guestHashes) {
  const window = report?.window;
  if (
    !report?.exercised ||
    !report.closed?.closed ||
    report.closed.was?.pc !== 'connected' ||
    report.closed.was?.dc !== 'open' ||
    !window?.proven ||
    !Number.isSafeInteger(window.from) ||
    !Number.isSafeInteger(window.to) ||
    window.to <= window.from ||
    !Number.isSafeInteger(battleFrom) ||
    battleFrom <= 0 ||
    window.from - POST_RECOVERY_MIN_FRAMES < battleFrom
  )
    return null;

  // The faulted interval supplies the outcome. Only settled battle frames
  // on either side can qualify its before/after state checks.
  for (const first of [window.from - POST_RECOVERY_MIN_FRAMES, window.to + SETTLED_AFTER_FRAMES]) {
    for (let frame = first; frame < first + POST_RECOVERY_MIN_FRAMES; frame++) {
      const host = hostHashes[frame];
      const guest = guestHashes[frame];
      if (host?.length !== 3 || guest?.length !== 3) return null;
      for (let field = 0; field < 3; field++) {
        if (!Number.isInteger(host[field]) || host[field] === 0 || host[field] !== guest[field]) return null;
      }
    }
  }
  return {
    grade: 'Unstable',
    finalizedFramesBefore: POST_RECOVERY_MIN_FRAMES,
    finalizedFramesAfter: POST_RECOVERY_MIN_FRAMES,
  };
}
