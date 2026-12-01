export type ArrivalChannel = EventTarget & Pick<RTCDataChannel, 'label'>;

export type FastFrameWindowSummary = Readonly<{
  observedFrames: number;
  missingFrames: number;
  longestGapFrames: number;
  maxAdvanceGapMs?: number;
}>;

export function createFastFrameWindow(startedAt?: number) {
  const frames = new Set<number>();
  let source: ArrivalChannel | undefined;
  let first = Infinity;
  let last = -1;
  let valid = true;
  let lastAdvanceAt = Number.isFinite(startedAt) ? startedAt : undefined;
  let maxAdvanceGapMs = 0;
  return {
    record(channel: ArrivalChannel, data: ArrayBuffer, at?: number) {
      if (!valid || data.byteLength < 8 || data.byteLength % 4) return;
      // Only the first int32, the newest frame tag in the input-wire header.
      const frame = new Int32Array(data, 0, 1)[0]!;
      if (frame < 0) return;
      source ??= channel;
      // Duplicate and delayed older tags cannot show that fresh inputs kept arriving.
      if (frame > last && lastAdvanceAt !== undefined) {
        if (at === undefined || !Number.isFinite(at) || at < lastAdvanceAt) lastAdvanceAt = undefined;
        else {
          maxAdvanceGapMs = Math.max(maxAdvanceGapMs, at - lastAdvanceAt);
          lastAdvanceAt = at;
        }
      }
      first = Math.min(first, frame);
      last = Math.max(last, frame);
      if (source !== channel || last - first >= 1200) {
        valid = false;
        frames.clear();
        return;
      }
      frames.add(frame);
    },
    summarize(channel?: ArrivalChannel, endedAt?: number): FastFrameWindowSummary | null {
      if (!valid || source !== channel || frames.size < 2) return null;
      const sorted = [...frames].sort((a, b) => a - b);
      let longestGapFrames = 0;
      for (let index = 1; index < sorted.length; index++) {
        longestGapFrames = Math.max(longestGapFrames, sorted[index]! - sorted[index - 1]! - 1);
      }
      const summary = { observedFrames: frames.size, missingFrames: last - first + 1 - frames.size, longestGapFrames };
      if (
        lastAdvanceAt === undefined ||
        endedAt === undefined ||
        !Number.isFinite(endedAt) ||
        endedAt < lastAdvanceAt
      ) {
        return summary;
      }
      return { ...summary, maxAdvanceGapMs: Math.max(maxAdvanceGapMs, endedAt - lastAdvanceAt) };
    },
  };
}

export function createInputArrivalProbe(
  now: () => number,
  fastFrameWindowOf: typeof createFastFrameWindow | null = null,
) {
  const gaps = new Map<'lockstep' | 'rollback-input', number[]>();
  let generation = 0;
  let fastFrames: ReturnType<typeof createFastFrameWindow> | undefined;
  const arm = () => {
    generation++;
    gaps.clear();
    fastFrames = fastFrameWindowOf?.(now());
  };
  const observe = (channel: ArrivalChannel, signal?: AbortSignal) => {
    const label = channel.label;
    if (label !== 'lockstep' && label !== 'rollback-input') return;
    let previousAt = 0;
    let seenGeneration = 0;
    channel.addEventListener(
      'message',
      (event) => {
        if (!generation || !(event instanceof MessageEvent) || !(event.data instanceof ArrayBuffer)) return;
        const at = now();
        if (label === 'rollback-input') fastFrames?.record(channel, event.data, at);
        if (seenGeneration === generation) {
          let samples = gaps.get(label);
          if (!samples) gaps.set(label, (samples = []));
          samples.push(at - previousAt);
          if (samples.length > 1200) samples.shift();
        }
        seenGeneration = generation;
        previousAt = at;
      },
      signal ? { signal } : undefined,
    );
  };
  const summarize = () =>
    Object.fromEntries(
      [...gaps].map(([label, intervals]) => {
        const sorted = intervals.slice().sort((a, b) => a - b);
        return [
          label,
          {
            samples: sorted.length,
            p50Ms: sorted[Math.ceil(sorted.length * 0.5) - 1],
            p95Ms: sorted[Math.ceil(sorted.length * 0.95) - 1],
            maxMs: sorted.at(-1),
          },
        ];
      }),
    );
  return {
    arm,
    observe,
    summarize,
    summarizeFastFrames: (channel?: ArrivalChannel) => fastFrames?.summarize(channel, now()) ?? null,
  };
}
