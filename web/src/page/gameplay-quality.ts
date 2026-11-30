// GQI v1 measures one peer's foreground Rollback window. Tick costs are elapsed
// main-thread times. The RTT sample is the latest available application ping.
const FRAME_MS = 1000 / 60;
const round = (value: number) => Math.round(value * 1000) / 1000;

interface Tick {
  path: string;
  step?: number;
  burstSteps?: number;
  workerCoproc?: boolean;
}

export function createGameplayQuality(start: number) {
  // Upper bounds in whole milliseconds, with the observed maximum for overflow.
  const gapCounts = new Uint32Array(257);
  let longestGap = 0;
  let lastForward = start;
  let forward = 0;
  let stalls = 0;
  let observed = 0;
  let replaySteps = 0;
  let stepMs = 0;
  let workerReplay = false;

  return {
    record(tick: Tick, at?: number) {
      observed++;
      if (tick.path === 'normal' && at !== undefined && tick.step !== undefined) {
        const gap = at - lastForward;
        lastForward = at;
        longestGap = Math.max(longestGap, gap);
        const bucket = Math.min(256, Math.max(0, Math.ceil(gap)));
        gapCounts[bucket] = gapCounts[bucket]! + 1;
        forward++;
        stepMs += tick.step;
      } else if (tick.path === 'stall') stalls++;
      else if (tick.path === 'replay') {
        replaySteps += tick.burstSteps ?? 0;
        workerReplay ||= !!tick.workerCoproc;
      }
    },
    summary(now: number, pingMs: number | null) {
      const elapsedMs = now - start;
      let remaining = Math.ceil(forward * 0.95);
      const bucket = forward ? gapCounts.findIndex((count) => (remaining -= count) <= 0) : -1;
      const gap = bucket < 0 ? null : bucket === 256 ? Math.ceil(longestGap) : bucket;
      const tps = elapsedMs > 0 ? (forward * 1000) / elapsedMs : null;
      const rtt = pingMs !== null && Number.isFinite(pingMs) && pingMs >= 0 ? pingMs : null;
      const stallShare = observed ? stalls / observed : null;
      const replayRate = forward && !workerReplay ? replaySteps / forward : null;
      const meanStep = forward ? stepMs / forward : null;
      const complete = elapsedMs >= 5000 && forward >= 120 && rtt !== null && replayRate !== null;
      const score =
        complete && tps !== null && gap !== null && meanStep !== null && stallShare !== null
          ? 100 *
            (Math.min(1, tps / 60) *
              Math.min(1, (2 * FRAME_MS) / rtt) *
              Math.min(1, (1.5 * FRAME_MS) / gap) *
              (1 / (1 + stallShare / 0.01)) *
              (1 / (1 + replayRate)) *
              Math.min(1, FRAME_MS / 2 / meanStep)) **
              (1 / 6)
          : null;
      return {
        version: 1,
        score: score === null ? null : round(score),
        durationMs: round(elapsedMs),
        forwardTicks: forward,
        profiledTicks: observed,
        forwardTps: tps === null ? null : round(tps),
        applicationRttMs: rtt === null ? null : round(rtt),
        forwardGapP95Ms: gap,
        inputStallShare: stallShare === null ? null : round(stallShare),
        replayStepsPerForwardTick: replayRate === null ? null : round(replayRate),
        meanNormalStepMs: meanStep === null ? null : round(meanStep),
      };
    },
  };
}
