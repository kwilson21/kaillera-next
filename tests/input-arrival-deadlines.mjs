// Shadow predictions at the receiver. The native feed hook supplies frame tags
// after wire decoding (including redundant history), without controller values.
export function createArrivalDeadlineProbe() {
  const frameMs = 1000 / 60;
  const horizon = 3;
  const received = new Int32Array(128).fill(-1);
  const pending = new Map();
  let newest = -1;
  let newestAt = 0;
  let cadence = frameMs;
  let observations = 0;
  let previous = null;
  let armed = false;
  let valid = true;
  let rtt = null;
  const counts = {
    scored: 0,
    late: 0,
    nominalErrors: 0,
    adaptiveErrors: 0,
    knownHoles: 0,
    lateHoles: 0,
    rttFitsLateHoles: 0,
  };

  return {
    arrival(tag, at) {
      if (!Number.isSafeInteger(tag) || tag < 0 || tag <= newest - received.length) return;
      received[tag % received.length] = tag;
      if (tag <= newest) return;
      if (newest >= 0) {
        const gap = Math.max(0, at - newestAt) / (tag - newest);
        cadence = 0.875 * cadence + 0.125 * Math.min(4 * frameMs, gap);
        observations++;
      }
      newest = tag;
      newestAt = at;
    },
    arm(ping) {
      armed = true;
      valid = true;
      previous = null;
      pending.clear();
      for (const key of Object.keys(counts)) counts[key] = 0;
      rtt = Number.isFinite(ping) && ping >= 0 ? ping : null;
    },
    forward(key, at) {
      if (!armed || !valid || key < 0) return;
      if ((previous !== null && key !== previous + 1) || key <= newest - received.length) {
        valid = false;
        return;
      }
      previous = key;
      const forecast = pending.get(key);
      if (forecast) {
        const late = received[key % received.length] !== key;
        counts.scored++;
        counts.late += Number(late);
        counts.nominalErrors += Number(forecast.nominal !== late);
        counts.adaptiveErrors += Number(forecast.adaptive !== late);
        if (forecast.hole) {
          counts.knownHoles++;
          if (late) {
            counts.lateHoles++;
            if (rtt !== null && at - forecast.at >= rtt) counts.rttFitsLateHoles++;
          }
        }
        pending.delete(key);
      }
      if (observations < 8) return;
      const target = key + horizon;
      const missing = received[target % received.length] !== target;
      const hole = missing && target <= newest;
      const deadline = at + horizon * frameMs;
      const misses = (interval) => missing && (hole || newestAt + (target - newest) * interval > deadline);
      pending.set(target, { nominal: misses(frameMs), adaptive: misses(cadence), hole, at });
    },
    summary() {
      return valid && counts.scored > 0 ? { version: 1, horizon, rttMs: rtt, ...counts } : null;
    },
  };
}
