export interface DelayObservation {
  readonly autoFrames: number;
  readonly protectedStart: boolean;
  readonly peerSamples: readonly (readonly number[])[];
}

interface DelayLink {
  readonly samples: number;
  readonly medianMs: number;
  readonly spreadMs: number;
}

export interface DelayRecommendation {
  readonly version: 1;
  readonly autoFrames: number;
  readonly proposedFrames: number;
  readonly links: readonly (DelayLink | null)[];
}

// The host uses the same startup RTT probes as Auto. The recommendation does
// not set the agreed delay. That remains the authority of the start handshake.
export function recommendDelayAtStart({
  autoFrames,
  protectedStart,
  peerSamples,
}: DelayObservation): DelayRecommendation {
  const links = peerSamples.map((samples) => {
    if (samples.length < 20 || samples.some((ms) => !Number.isFinite(ms) || ms <= 0)) return null;
    const sorted = [...samples].sort((a, b) => a - b);
    return {
      samples: sorted.length,
      medianMs: sorted[Math.floor(sorted.length / 2)]!,
      spreadMs: sorted[Math.floor(sorted.length * 0.75)]! - sorted[Math.floor(sorted.length * 0.25)]!,
    };
  });
  const eligible =
    !protectedStart &&
    Number.isInteger(autoFrames) &&
    autoFrames >= 6 &&
    autoFrames <= 8 &&
    links.length > 0 &&
    links.every((link) => link !== null && link.medianMs <= 200) &&
    links.some((link) => link !== null && link.spreadMs >= 32);
  return { version: 1, autoFrames, proposedFrames: eligible ? autoFrames - 2 : autoFrames, links };
}

type DelayShadowReport = Pick<DelayRecommendation, 'version' | 'autoFrames' | 'proposedFrames'>;

export function createDelayShadow() {
  let enabled = false;
  let latest: DelayShadowReport | null = null;
  return {
    get enabled() {
      return enabled;
    },
    setEnabled(value: boolean) {
      enabled = value;
      if (!value) latest = null;
    },
    clear() {
      latest = null;
    },
    read() {
      return latest;
    },
    observe(observation: DelayObservation) {
      latest = null;
      if (!enabled || observation.protectedStart) return;
      const { version, autoFrames, proposedFrames } = recommendDelayAtStart(observation);
      latest = Object.freeze({ version, autoFrames, proposedFrames });
    },
  };
}
