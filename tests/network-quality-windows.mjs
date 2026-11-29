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

function observeQuality(start, baseline, stop, rtt, log) {
  if (stop.at <= start.t || !stop.timingCoverage) return null;
  const depths = [];
  let stallTimeout = false;
  let autoDelayFrames = null;
  for (const line of log) {
    const [, time, , message = ''] = line.split('\t', 4);
    const at = Number(time);
    if (at < stop.at && autoDelayFrames === null) {
      const delay = AUTO_DELAY.exec(message);
      if (delay) autoDelayFrames = Number(delay[1]);
    }
    if (!(at >= start.t && at < stop.at)) continue;
    const replay = REPLAY_START.exec(message);
    if (replay) depths.push(Number(replay[1]));
    if (message.startsWith('RB-INPUT-STALL-TIMEOUT ')) stallTimeout = true;
  }
  const durationMs = stop.at - start.t;
  const frames = delta(start.f, stop.frame);
  const canUsePacing =
    frames !== null &&
    !stallTimeout &&
    Number(log[0]?.split('\t')[1]) <= start.t &&
    delta(baseline.resyncs, stop.snapshot.resyncs) === 0 &&
    delta(baseline.failedRollbacks, stop.snapshot.failedRollbacks) === 0;
  return {
    durationMs,
    forwardFps: canUsePacing ? (frames * 1000) / durationMs : null,
    replayDepthP95: canUsePacing ? replayDepthP95(depths) : null,
    rtt,
    ...(stop.relayPath && { iceRttMs: stop.relayPath.iceRttMs }),
    ...(stop.fastFrameGaps !== undefined && { fastFrameGaps: stop.fastFrameGaps }),
    arrivalGaps: stop.arrivalGaps,
    normalStepP95Ms: stop.normalStepP95Ms,
    timingCoverage: stop.timingCoverage,
    autoDelayFrames,
  };
}

// Any refreshed observation and its earlier control predict the same
// untouched outcome. Each observation has its own receiver and tick window.
export function networkQualityWindow(peer) {
  const { midpoint, refresh, end, start, outcomeTicks: ticks = [], outcomeCovered } = peer.networkBaseline ?? {};
  const { fpsWindowStart, fpsWindowEnd } = peer;
  const boundary = refresh ?? midpoint;
  if (!midpoint || !fpsWindowEnd || boundary.at >= fpsWindowEnd.t || !ticks.length || !outcomeCovered) return null;
  const log = peer.sync.split('\n');
  const observationStart = refresh ? { t: midpoint.at, f: midpoint.frame } : fpsWindowStart;
  const observation = observeQuality(observationStart, refresh ? midpoint.snapshot : start, boundary, start.rtt, log);
  const priorObservation = refresh && observeQuality(fpsWindowStart, start, midpoint, start.rtt, log);
  if (!observation || (refresh && !priorObservation) || Number(log[0]?.split('\t')[1]) > boundary.at) return null;

  const depths = [];
  let stallTimeouts = 0;
  for (const line of log) {
    const [, time, , message = ''] = line.split('\t', 4);
    if (!(Number(time) >= boundary.at && Number(time) < fpsWindowEnd.t)) continue;
    const replay = REPLAY_START.exec(message);
    if (replay) depths.push(Number(replay[1]));
    if (message.startsWith('RB-INPUT-STALL-TIMEOUT ')) stallTimeouts++;
  }
  const resyncs = delta(boundary.snapshot.resyncs, end.resyncs);
  const failedRollbacks = delta(boundary.snapshot.failedRollbacks, end.failedRollbacks);
  if (resyncs === null || failedRollbacks === null) return null;
  const durationMs = fpsWindowEnd.t - boundary.at;
  const forwardTicks = ticks.filter((tick) => tick.path === 'normal');
  const forwardTimes = [boundary.at, ...forwardTicks.map((tick) => tick.at), fpsWindowEnd.t];
  const stepTimes = forwardTicks
    .map((tick) => tick.step)
    .filter(Number.isFinite)
    .sort((a, b) => a - b);
  return {
    observation,
    ...(refresh && { priorObservation }),
    outcome: {
      forwardFps: ((fpsWindowEnd.f - boundary.frame) * 1000) / durationMs,
      forwardGapMaxMs: Math.max(...forwardTimes.slice(1).map((at, index) => at - forwardTimes[index])),
      normalStepMedianMs: stepTimes[Math.ceil(stepTimes.length / 2) - 1] ?? null,
      durationMs,
      ticks: ticks.length,
      replayDepthP95: replayDepthP95(depths),
      replayEvents: depths.length,
      stallTicks: ticks.filter((tick) => tick.path === 'stall').length,
      stallTimeouts,
      resyncs,
      failedRollbacks,
    },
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
