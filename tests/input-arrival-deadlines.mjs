// Shadow predictions at the receiver. The native feed hook supplies frame tags
// after wire decoding (including redundant history), without controller values.
export function createArrivalDeadlineProbe(minimumDelay) {
  const frameMs = 1000 / 60;
  const horizon = 3;
  const received = new Int32Array(128).fill(-1);
  const pending = new Map();
  const lateUses = new Map();
  let newlyLate = [];
  let newest = -1;
  let newestAt = 0;
  let cadence = frameMs;
  let observations = 0;
  let previous = null;
  let lastScoredLate = null;
  let armed = false;
  let discontinuity = null;
  let rtt = null;
  const counts = {
    scored: 0,
    late: 0,
    nominalErrors: 0,
    adaptiveErrors: 0,
    persistenceErrors: 0,
    nominalFalseLate: 0,
    adaptiveFalseLate: 0,
    persistenceFalseLate: 0,
    nativeLateReceipts: 0,
    nativeLateCorrections: 0,
    forecastLateCorrections: 0,
    knownHoles: 0,
    lateHoles: 0,
    rttFitsLateHoles: 0,
  };

  return {
    arrival(tag, at, feedResult) {
      if (!Number.isSafeInteger(tag) || tag < 0 || tag <= newest - received.length) return;
      const forecastLate = lateUses.get(tag);
      if (forecastLate !== undefined) {
        lateUses.delete(tag);
        if (feedResult === 0 || feedResult === 1) {
          counts.nativeLateReceipts++;
          if (feedResult === 1) {
            counts.nativeLateCorrections++;
            counts.forecastLateCorrections += Number(forecastLate);
          }
        }
      }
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
    arm(ping, delay) {
      armed = true;
      discontinuity = null;
      previous = null;
      lastScoredLate = null;
      pending.clear();
      lateUses.clear();
      for (const key of Object.keys(counts)) counts[key] = 0;
      const reductions = Number.isSafeInteger(delay) ? Math.max(0, Math.min(horizon - 1, delay - minimumDelay)) : 0;
      newlyLate = Array(reductions).fill(0);
      rtt = Number.isFinite(ping) && ping >= 0 ? ping : null;
    },
    forward(key, at) {
      if (!armed || discontinuity || key < 0) return;
      if ((previous !== null && key !== previous + 1) || key <= newest - received.length) {
        discontinuity = {
          reason: previous !== null && key !== previous + 1 ? 'forward discontinuity' : 'receipt history overwritten',
          previous,
          key,
          newestReceipt: newest,
        };
        return;
      }
      previous = key;
      lateUses.delete(key - received.length);
      // At the current forward tick a lower delay would first use a newer tag.
      for (let earlier = 1; earlier <= newlyLate.length; earlier++) {
        const target = key + earlier;
        const future = pending.get(target);
        if (future) future.earlierLate[earlier - 1] = received[target % received.length] !== target;
      }
      const forecast = pending.get(key);
      if (forecast) {
        const late = received[key % received.length] !== key;
        counts.scored++;
        counts.late += Number(late);
        if (!late) {
          for (const [index, missed] of forecast.earlierLate.entries()) if (missed) newlyLate[index]++;
        }
        counts.nominalErrors += Number(forecast.nominal !== late);
        counts.adaptiveErrors += Number(forecast.adaptive !== late);
        counts.persistenceErrors += Number(forecast.persistence !== late);
        counts.nominalFalseLate += Number(forecast.nominal && !late);
        counts.adaptiveFalseLate += Number(forecast.adaptive && !late);
        counts.persistenceFalseLate += Number(forecast.persistence && !late);
        lastScoredLate = late;
        if (late) lateUses.set(key, forecast.persistence);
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
      const nominal = misses(frameMs);
      pending.set(target, {
        nominal,
        adaptive: misses(cadence),
        persistence: missing && (lastScoredLate ?? nominal),
        hole,
        at,
        earlierLate: [],
      });
    },
    incompleteReason() {
      return (
        discontinuity ?? (!counts.scored ? { reason: 'no scored first use', lastUse: previous, observations } : null)
      );
    },
    summary() {
      if (discontinuity || !counts.scored) return null;
      return {
        version: 2,
        horizon,
        rttMs: rtt,
        ...counts,
        earlierUse: newlyLate.map((added, index) => ({
          framesEarlier: index + 1,
          newlyLate: added,
          late: counts.late + added,
        })),
      };
    },
  };
}
