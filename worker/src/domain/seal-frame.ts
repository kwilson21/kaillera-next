import { SEAL_REPORT_DEADLINE_S } from '../../../shared/constants.ts';

export interface SealCollection {
  readonly attemptId: number;
  readonly departedSlot: number;
  readonly expectedReporters: readonly number[];
  readonly startedAtMs: number;
  readonly deadlineAtMs: number;
  readonly reports: ReadonlyMap<number, number>;
  readonly finalizedSealFrame: number | null;
}

export function startSealCollection(
  attemptId: number,
  departedSlot: number,
  remainingSlots: readonly number[],
  nowMs: number,
): SealCollection {
  const expected = remainingSlots.filter((s) => s !== departedSlot);
  return {
    attemptId,
    departedSlot,
    expectedReporters: expected,
    startedAtMs: nowMs,
    deadlineAtMs: nowMs + SEAL_REPORT_DEADLINE_S * 1000,
    reports: new Map(),
    finalizedSealFrame: expected.length === 0 ? 0 : null,
  };
}

/**
 * Record one remaining peer's highest contiguous received frame from the departed slot.
 * Once all expected peers report (or deadline expires), atomically picks `sealFrame = max(reported) + 1`.
 */
export function recordSealReport(
  collection: SealCollection,
  reporterSlot: number,
  highestContiguousFrame: number,
  nowMs: number,
): SealCollection {
  if (collection.finalizedSealFrame !== null) return collection;
  // Exclude late reports received at or after the 3s deadline before mutating collection (D7).
  if (nowMs >= collection.deadlineAtMs) {
    return finalizeSeal(collection);
  }
  if (!collection.expectedReporters.includes(reporterSlot)) return collection;
  if (!Number.isInteger(highestContiguousFrame) || highestContiguousFrame < -1) return collection;

  const nextReports = new Map(collection.reports);
  if (!nextReports.has(reporterSlot)) {
    nextReports.set(reporterSlot, highestContiguousFrame);
  }

  const allReported = collection.expectedReporters.every((slot) => nextReports.has(slot));
  if (allReported) {
    return finalizeSeal({ ...collection, reports: nextReports });
  }
  return { ...collection, reports: nextReports };
}

/** Wake-time deadline evaluator: excludes non-reporting peers after 3s deadline (D7). */
export function evaluateSealDeadline(collection: SealCollection, nowMs: number): SealCollection {
  if (collection.finalizedSealFrame !== null) return collection;
  if (nowMs < collection.deadlineAtMs) return collection;
  return finalizeSeal(collection);
}

function finalizeSeal(collection: SealCollection): SealCollection {
  let maxReported = -1;
  for (const frame of collection.reports.values()) {
    if (frame > maxReported) maxReported = frame;
  }
  return {
    ...collection,
    finalizedSealFrame: maxReported + 1,
  };
}
