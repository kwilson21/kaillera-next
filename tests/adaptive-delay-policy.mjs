import { recommendDelayAtStart } from '../web/src/play/delay-recommendation.ts';

export { recommendDelayAtStart };

export const startupDelayFixture = {
  autoFrames: 7,
  peerSamples: [Array.from({ length: 20 }, (_, index) => 110 + index * 5)],
};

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

export const installFixedDelay = (host, frames) =>
  host.evaluate((delay) => {
    const current = window.KNCore.delayAtStart;
    window.KNCore.delayAtStart = (saved, negotiated) => current(saved, negotiated > 0 ? delay : negotiated);
  }, frames);
