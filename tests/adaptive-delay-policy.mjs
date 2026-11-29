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
