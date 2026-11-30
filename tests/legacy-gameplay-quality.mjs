// Older engines expose timestamped ticks in a rolling array. Consume each tick
// once while it is still retained, using the same bounded meter as current builds.
import { createGameplayQuality } from '../web/src/page/gameplay-quality.ts';

export function observe(getTicks, start) {
  const ring = getTicks();
  if (!ring?.length) return null;
  const meter = createGameplayQuality(start);
  let last = ring.at(-1);
  let complete = true;
  function sample() {
    if (!complete) return;
    const index = ring.lastIndexOf(last);
    if (index < 0 || getTicks() !== ring) {
      complete = false;
      return;
    }
    for (let i = index + 1; i < ring.length; i++) {
      const tick = ring[i];
      meter.record(tick, tick.at);
    }
    last = ring.at(-1);
  }
  const timer = setInterval(sample, 1000);
  return {
    sample,
    finish(end, ping) {
      clearInterval(timer);
      sample();
      return complete ? meter.summary(end, ping) : null;
    },
  };
}

export function startWindow(engine, getTicks, start) {
  if (engine.getGameplayQuality) {
    engine.startGameplayQualityWindow?.(start);
    return () => engine.getGameplayQuality();
  }
  const observer = observe(getTicks, start);
  return (end) => observer?.finish(end, engine.getHudCounters().pingMs) ?? null;
}
