import { startEvery } from '../poll.ts';
import { type ArrivalChannel, createFastFrameWindow, createInputArrivalProbe } from './network-arrivals.ts';
import { classifyNetworkQuality, type NetworkQualityGrade } from './network-quality.ts';

const WINDOW_MS = 10_000;
const MAX_WINDOW_MS = 12_000;
const POLL_MS = 1_000;

type ProfileTick = { readonly at: number; readonly path: string; readonly step?: number };
type Source = {
  ordered: ArrivalChannel;
  fast: ArrivalChannel;
  epoch: number;
  resyncs: number;
  request: number;
  failedRollbacks: number;
  frame: number;
  rtt: readonly number[];
};
type Report = Readonly<{ version: 1; grade: NetworkQualityGrade }>;

function sameStream(a: Source, b: Source) {
  return (
    a.ordered === b.ordered &&
    a.fast === b.fast &&
    a.epoch === b.epoch &&
    a.resyncs === b.resyncs &&
    a.request === b.request &&
    a.failedRollbacks === b.failedRollbacks &&
    a.frame <= b.frame
  );
}

function stepP95(ticks: readonly ProfileTick[], from: number, to: number) {
  if (!ticks.length || ticks[0]!.at > from) return null;
  const steps: number[] = [];
  for (const { at, path, step } of ticks) {
    if (at >= from && at < to && path === 'normal' && typeof step === 'number' && Number.isFinite(step)) {
      steps.push(step);
    }
  }
  steps.sort((a, b) => a - b);
  return steps.length >= 12 ? +steps[Math.floor((steps.length - 1) * 0.95)]!.toFixed(2) : null;
}

export function createNetworkQualityShadow({
  source,
  profile,
  now = () => performance.now(),
  repeat = startEvery,
}: {
  source: () => Source | null;
  profile: () => readonly ProfileTick[];
  now?: () => number;
  repeat?: typeof startEvery;
}) {
  let stop: (() => void) | null = null;
  let current: {
    at: number;
    source: Source;
    listeners: AbortController;
    arrivals: ReturnType<typeof createInputArrivalProbe>;
  } | null = null;
  let report: Report | null = null;
  let pending: NetworkQualityGrade | null = null;
  let evaluatedAt = -Infinity;

  const clear = () => {
    current?.listeners.abort();
    current = null;
    report = null;
    pending = null;
    evaluatedAt = -Infinity;
  };

  const poll = () => {
    if (!stop) return;
    const next = source();
    const at = now();
    if (!next) {
      clear();
      return;
    }
    if (!current || !sameStream(current.source, next) || at < current.at || at - current.at > MAX_WINDOW_MS) {
      clear();
      const listeners = new AbortController();
      const arrivals = createInputArrivalProbe(now, createFastFrameWindow);
      current = { at, source: next, listeners, arrivals };
      arrivals.arm();
      for (const channel of [next.ordered, next.fast]) {
        arrivals.observe(channel, listeners.signal);
        channel.addEventListener('close', clear, { signal: listeners.signal });
      }
      return;
    }
    const durationMs = at - current.at;
    if (durationMs < WINDOW_MS) return;

    const rtt = next.rtt.filter((ms) => Number.isFinite(ms) && ms > 0).sort((a, b) => a - b);
    const step = stepP95(profile(), current.at, at);
    const grade = classifyNetworkQuality(
      {
        timingCoverage: step !== null,
        durationMs,
        forwardFps: ((next.frame - current.source.frame) * 1000) / durationMs,
        normalStepP95Ms: step,
        rtt: rtt.length
          ? {
              samples: rtt.length,
              p50Ms: rtt[Math.ceil(rtt.length * 0.5) - 1]!,
              p95Ms: rtt[Math.ceil(rtt.length * 0.95) - 1]!,
            }
          : null,
        arrivalGaps: current.arrivals.summarize(),
        fastFrameGaps: current.arrivals.summarizeFastFrames(next.fast),
      },
      'pacing',
      48,
    );
    if (grade === null || !report || grade === report.grade || grade === pending) {
      report = grade === null ? null : Object.freeze({ version: 1, grade });
      pending = null;
    } else {
      pending = grade;
    }
    evaluatedAt = at;
    current.at = at;
    current.source = next;
    current.arrivals.arm();
  };

  return {
    clear,
    get observing() {
      return current !== null;
    },
    setEnabled(enabled: boolean) {
      if (!!stop === enabled) return;
      if (enabled) {
        stop = repeat(poll, POLL_MS);
        poll();
      } else {
        const cancel = stop;
        stop = null;
        cancel?.();
        clear();
      }
    },
    read(): Report | null {
      if (!report || !current) return null;
      const next = source();
      const elapsed = now() - evaluatedAt;
      if (!next || !sameStream(current.source, next) || elapsed < 0 || elapsed > MAX_WINDOW_MS) clear();
      return report;
    },
  };
}
