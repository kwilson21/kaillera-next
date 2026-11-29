/**
 * Experimental start-only selector. Capture uses the same bounded application
 * RTT probes that Auto already has. This function also runs in the loopback
 * browser harness, so it has no dependencies outside its argument.
 */
export function recommendDelayAtStart({ autoFrames, protectedStart, peerSamples }) {
  const links = peerSamples.map((samples) => {
    if (samples.length < 20 || samples.some((ms) => !Number.isFinite(ms) || ms <= 0)) return null;
    const sorted = samples.toSorted((a, b) => a - b);
    return {
      samples: sorted.length,
      medianMs: sorted[Math.floor(sorted.length / 2)],
      spreadMs: sorted[Math.floor(sorted.length * 0.75)] - sorted[Math.floor(sorted.length * 0.25)],
    };
  });
  const eligible =
    !protectedStart &&
    Number.isInteger(autoFrames) &&
    autoFrames >= 6 &&
    autoFrames <= 8 &&
    links.length > 0 &&
    links.every((link) => link && link.medianMs <= 200) &&
    links.some((link) => link.spreadMs >= 32);
  return { version: 1, autoFrames, proposedFrames: eligible ? autoFrames - 2 : autoFrames, links };
}

export const addDelayTrialPolicy = (context) =>
  context.addInitScript({ content: `window.__knRecommendDelay = (${recommendDelayAtStart});` });

export const installDelayTrial = (host, mode, fixture = null) =>
  host.evaluate(
    ({ mode, fixture }) => {
      const original = window.KNCore.delayAtStart;
      window.KNCore.delayAtStart = (saved, negotiated) => {
        const peers = Object.values(window.NetplayRollback?._getPeers() ?? {}).filter(
          (peer) => Number.isInteger(peer.slot) && peer.slot >= 1,
        );
        const base = original(saved, negotiated);
        const protectedStart =
          saved >= 0 ||
          window.getFixedDelayPreference?.() !== undefined ||
          peers.some((peer) => peer.fixedDelay !== undefined);
        const useFixture =
          fixture !== null && !protectedStart && base > 0 && peers.length === fixture.peerSamples.length;
        const observation = useFixture
          ? fixture
          : { autoFrames: base, peerSamples: peers.map((peer) => peer.rttSamples ?? []) };
        const recommendation = window.__knRecommendDelay({ ...observation, protectedStart });
        const appliedFrames = mode === 'apply' ? recommendation.proposedFrames : observation.autoFrames;
        window.__knDelayRecommendation = {
          ...recommendation,
          mode,
          appliedFrames,
          ...(fixture && { fixtureUsed: useFixture }),
        };
        return appliedFrames;
      };
    },
    { mode, fixture },
  );
