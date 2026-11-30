// A loopback probe for scripted button edges. Existing forward-tick traces
// identify the authored frame that reached the native input writer.
export function createLocalInputTiming(slot, now = () => performance.now()) {
  const marks = new Map();
  let held = 0;
  return {
    observe(frame, buttons) {
      const pressed = buttons & ~held;
      if (pressed && Number.isSafeInteger(frame) && frame >= 0 && marks.size < 128) {
        marks.set(frame, { at: now(), pressed });
      }
      held = buttons;
    },
    summarize(sync, delay, nextFrame) {
      const pending = new Map(marks);
      let censored = 0;
      if (Number.isSafeInteger(nextFrame) && nextFrame >= 0 && Number.isSafeInteger(delay) && delay >= 0) {
        // The snapshot stops before nextFrame. An edge due at that frame or later cannot be scored.
        for (const key of pending.keys()) {
          if (key < nextFrame - delay) continue;
          pending.delete(key);
          censored++;
        }
      }
      const durations = [];
      for (const line of sync.split('\n')) {
        const [, time, , message = ''] = line.split('\t', 4);
        const match = /^NORMAL-INPUT-TR f=(\d+) apply=(\d+) L(\d+)@(\d+)\[(\d+),/.exec(message);
        if (!match) continue;
        const [, frame, key, localSlot, appliedKey, buttons] = match.map(Number);
        if (localSlot !== slot || key !== appliedKey || frame - key !== delay) continue;
        const mark = pending.get(key);
        if (!mark || (buttons & mark.pressed) !== mark.pressed) continue;
        const duration = Number(time) - mark.at;
        if (!Number.isFinite(duration) || duration < 0) continue;
        pending.delete(key);
        durations.push(duration);
      }
      durations.sort((a, b) => a - b);
      return {
        samples: durations.length,
        unmatched: pending.size,
        censored,
        p50Ms: durations[Math.ceil(durations.length * 0.5) - 1] ?? null,
        p95Ms: durations[Math.ceil(durations.length * 0.95) - 1] ?? null,
      };
    },
  };
}
