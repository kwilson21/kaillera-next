/** Synthetic development data for the network classifier. No controller or match data. */
import { createLinkSchedule, createSeededRandom } from '../tests/link-schedule.mjs';
import { createFastFrameWindow, createInputFault } from '../tests/rb-page-network.mjs';
import { createArrivalDeadlineProbe } from '../tests/input-arrival-deadlines.mjs';
import { outcomeGrade } from '../tests/network-quality-windows.mjs';

import { recommendDelayAtStart } from '../tests/adaptive-delay-policy.mjs';

const compareStartupProbes = process.argv.includes('--compare-startup-probes');
const compareDelay = compareStartupProbes || process.argv.includes('--compare-delay');
const compareArrival = process.argv.includes('--compare-arrival');
const fastFrameGaps = process.argv.includes('--fast-frame-gaps');
if (compareDelay && compareArrival) throw new Error('Choose one comparison per dataset');

// Whole link families are held out. Numbers specify a base and a uniform range.
const families = [
  { name: 'wired', delay: [5, 24], jitter: [0, 8] },
  { name: 'steady-high', delay: [142, 25], jitter: [0, 12] },
  { name: 'wan', delay: [28, 100], jitter: [5, 18] },
  { name: 'busy-queue', delay: [35, 130], jitter: [10, 20], hold: [24, 170, 170], fastLoss: 0.7 },
  { name: 'outages', delay: [25, 90], jitter: [0, 25], hold: [380, 5200, 500], fastLoss: 1 },
  { name: 'cpu-loaded', delay: [2, 40], jitter: [0, 35], cpu: [25, 40] },
  { name: 'metro-mixed', delay: [3, 90], jitter: [6, 65], hold: [70, 15, 190], fastLoss: 0.1, test: true },
  { name: 'cross-region', delay: [127, 50], jitter: [10, 25], fastLoss: 0.08, test: true },
  { name: 'long-tail', delay: [40, 175], jitter: [40, 60], hold: [42, 90, 350], fastLoss: 0.25, test: true },
  { name: 'intermittent', delay: [6, 100], jitter: [0, 35], hold: [453, 5800, 1000], fastLoss: 1, test: true },
  { name: 'low-end-cpu', delay: [8, 35], jitter: [1, 8], cpu: [22, 28], test: true },
];
const frameMs = 1000 / 60;
const referenceDelayFrames = 4;
const windowFrames = 420;
const windowsPerSession = 6;
if (fastFrameGaps) {
  families.push(
    { name: 'light-loss', delay: [18, 75], jitter: [2, 16], fastLoss: 0.02, fastBurst: 1 },
    { name: 'light-bursts', delay: [20, 100], jitter: [8, 38], fastLoss: 0.007 },
    { name: 'loss-under-jitter', delay: [37, 88], jitter: [25, 46], fastLoss: 0.03, fastBurst: 2, test: true },
  );
}

function stats(values) {
  if (!values.length) return null;
  const sorted = values.slice().sort((a, b) => a - b);
  return {
    samples: sorted.length,
    p50Ms: sorted[Math.ceil(sorted.length * 0.5) - 1],
    p95Ms: sorted[Math.ceil(sorted.length * 0.95) - 1],
    maxMs: sorted.at(-1),
  };
}

function baselineDelay(samples, upperQuantile = 1) {
  // Mirrors the current IQR-filtered Auto control for synthetic startup RTTs.
  const sorted = samples.slice().sort((a, b) => a - b);
  const q1 = sorted[5];
  const q3 = sorted[15];
  const iqr = q3 - q1;
  const kept = sorted.filter((ms) => ms >= q1 - 1.5 * iqr && ms <= q3 + 1.5 * iqr);
  const median = kept[Math.floor(kept.length / 2)];
  const upper = kept[Math.ceil(upperQuantile * kept.length) - 1];
  const frames = Math.ceil((median / 2 + upper - median + 16.67) / 16.67) - 4;
  return Math.max(1, Math.min(12, frames));
}

function startupChoices(samples, autoFrames) {
  const policy = recommendDelayAtStart({ autoFrames, protectedStart: false, peerSamples: [samples] });
  return {
    auto: autoFrames,
    deterministic: policy.proposedFrames,
    p90: Math.max(autoFrames - 2, baselineDelay(samples, 0.9)),
    p95: Math.max(autoFrames - 2, baselineDelay(samples, 0.95)),
  };
}

function delayCounterfactuals(arrivalDepths, autoDelayFrames) {
  const candidates = [autoDelayFrames, autoDelayFrames - 1, autoDelayFrames - 2].filter((frames) => frames >= 1);
  return Object.fromEntries(
    candidates.map((frames) => {
      const depths = arrivalDepths.map((depth) => Math.max(0, depth - frames));
      return [
        frames,
        {
          replaySteps: depths.reduce((total, depth) => total + Math.min(depth, 7), 0),
          lateBeyondVisibleLimit: depths.filter((depth) => depth > 7).length,
          timeout: depths.some((depth) => depth * frameMs > 5000),
        },
      ];
    }),
  );
}

function simulate(family, seed) {
  const random = createSeededRandom(seed);
  const sample = ([base, range]) => base + random() * range;
  const lat = sample(family.delay);
  const jitter = sample(family.jitter);
  const step = family.cpu ? sample(family.cpu) : 2 + random() * 8;
  const [every, holdBase, holdRange] = family.hold ?? [0, 0, 0];
  const hold = sample([holdBase, holdRange]);
  const net = createLinkSchedule({ lat, jitter, random: createSeededRandom(seed ^ 0x253a1e31) });
  const link = net.link();
  const reliable = net.channel(link, 'lockstep');
  const fast = net.channel(link, 'rollback-input');
  const faults = createInputFault(
    { seed: seed ^ 0x7b1245a3, fastLossRate: family.fastLoss ?? 0, fastBurstLength: family.fastBurst ?? 4 },
    createSeededRandom,
  );
  const total = windowFrames * windowsPerSession;
  const firstArrival = Array(total).fill(Infinity);
  const arrivals = { lockstep: [], 'rollback-input': [] };
  const deliveredFastFrames = [];
  const deadlineProbe = compareArrival ? createArrivalDeadlineProbe() : null;
  const drain = (until) => {
    for (let at = net.wakeAt(link, 0); at <= until; at = net.wakeAt(link, at)) {
      for (const ch of [reliable, fast]) {
        for (const frame of net.take(ch, at)) {
          arrivals[ch.label].push(at);
          if (fastFrameGaps && ch === fast) deliveredFastFrames.push({ frame, at });
          firstArrival[frame] = Math.min(firstArrival[frame], at);
          if (deadlineProbe) {
            // Dual's fast packet carries up to seven earlier frame tags. The
            // model gives the reliable packet just its header (no ACK model).
            const from = ch === fast ? Math.max(0, frame - 7) : frame;
            for (let tag = from; tag <= frame; tag++) deadlineProbe.arrival(tag, until);
          }
        }
      }
    }
  };
  const rtt = Array.from({ length: 20 }, () => 2 * lat + random() * 2 * jitter);
  const autoDelayFrames = baselineDelay(rtt);
  const recommendation = compareDelay
    ? recommendDelayAtStart({ autoFrames: autoDelayFrames, protectedStart: false, peerSamples: [rtt] })
    : null;
  let startupProbes;
  if (compareStartupProbes) {
    const repeat = createSeededRandom(seed ^ 0x7354f019);
    const second = Array.from({ length: 20 }, () => 2 * lat + repeat() * 2 * jitter);
    startupProbes = [startupChoices(rtt, autoDelayFrames), startupChoices(second, baselineDelay(second))];
  }

  const phase = every ? Math.floor(random() * every) : 0;
  const cadence = family.cpu ? Math.max(frameMs, step * 0.75) : frameMs;

  for (let frame = 0; frame < total; frame++) {
    const at = frame * cadence;
    drain(at);
    if (deadlineProbe) {
      if (frame === windowFrames) deadlineProbe.arm(stats(rtt).p50Ms);
      deadlineProbe.forward(frame - referenceDelayFrames, at);
    }
    const deferred = every && (frame + phase) % every === 0 ? hold : 0;
    net.send(reliable, frame, 24, deferred, at);
    if (!faults.dropFast()) net.send(fast, frame, 24, 0, at);
  }
  if (deadlineProbe) return deadlineProbe.summary();
  drain(Number.MAX_SAFE_INTEGER);

  const durationMs = windowFrames * cadence;
  const featureWindows = Array.from({ length: windowsPerSession }, (_, index) => {
    const start = index * durationMs;
    const end = start + durationMs;
    const arrivalGaps = Object.fromEntries(
      Object.entries(arrivals).map(([label, times]) => {
        const window = times.filter((at) => at >= start && at < end);
        return [label, stats(window.slice(1).map((at, i) => at - window[i]))];
      }),
    );
    const coverage = fastFrameGaps ? createFastFrameWindow() : null;
    if (coverage) {
      for (const { frame, at } of deliveredFastFrames) {
        if (at >= start && at < end) coverage.record(fast, new Int32Array([frame, 0]).buffer);
      }
    }
    return {
      durationMs,
      rtt: stats(rtt),
      arrivalGaps,
      ...(coverage && { fastFrameGaps: coverage.summarize(fast) }),
      normalStepP95Ms: step,
      timingCoverage: true,
      autoDelayFrames,
    };
  });

  return featureWindows.slice(0, -1).map((observation, index) => {
    const from = (index + 1) * windowFrames;
    const arrivalDepths = firstArrival
      .slice(from, from + windowFrames)
      .map((at, i) => Math.ceil((at - (from + i) * cadence) / frameMs));
    const depths = arrivalDepths.map((depth) => Math.max(0, depth - referenceDelayFrames));
    const positiveDepths = depths.filter((depth) => depth > 0);
    const outcome = {
      durationMs,
      ticks: windowFrames,
      replayDepthP95: stats(positiveDepths)?.p95Ms ?? 0,
      replayEvents: positiveDepths.length,
      stallTicks: depths.filter((depth) => depth > 7).length,
      stallTimeouts: Number(depths.some((depth) => depth * frameMs > 5000)),
      resyncs: 0,
      failedRollbacks: 0,
    };
    const window = { observation, outcome };
    const result = { ...window, grade: outcomeGrade(window, Boolean(family.cpu)) };
    if (recommendation) {
      result.delay = {
        recommendation,
        counterfactuals: delayCounterfactuals(arrivalDepths, autoDelayFrames),
        ...(startupProbes && { startupProbes }),
      };
    }
    return result;
  });
}

const sessions = families.flatMap((family, index) =>
  Array.from({ length: 28 }, (_, trial) => ({
    family: family.name,
    seed: 9171 + 53 * (index * 28 + trial),
    partition: family.test ? 'test' : 'development',
    deviceControl: Boolean(family.cpu),
    [compareArrival ? 'arrivalDeadlines' : 'windows']: simulate(family, 9171 + 53 * (index * 28 + trial)),
  })),
);
process.stdout.write(
  JSON.stringify({
    version: compareDelay ? 2 : 1,
    ...(compareStartupProbes && { startupProbeVersion: 1 }),
    ...(compareArrival && { study: 'arrival-deadlines-v1' }),
    ...(fastFrameGaps && { featureVersion: 2 }),
    referenceDelayFrames,
    sessions,
  }),
);
