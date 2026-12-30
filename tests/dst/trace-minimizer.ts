export interface MinimizeTraceOptions {
  /** Skip deleting the second of two adjacent structurally equal chunks (default: true). */
  readonly skipEqualChunks?: boolean;
  /** Skip re-evaluating an exact candidate trace already tested in this minimization run (default: true). */
  readonly cacheTestedTraces?: boolean;
  /** Hard cap on oracle invocations to guarantee bounded runtime (default: 5000). */
  readonly maxOracleCalls?: number;
}

export interface MinimizeTraceResult<T> {
  readonly minimized: T[];
  readonly originalLength: number;
  readonly oracleCalls: number;
  readonly skippedEqualChunks: number;
  readonly skippedCachedTraces: number;
  readonly hitCallCap: boolean;
}

function chunksHaveEqualKeys(
  keys: readonly string[],
  aStart: number,
  aEnd: number,
  bStart: number,
  bEnd: number,
): boolean {
  const len = aEnd - aStart;
  if (len !== bEnd - bStart) return false;
  for (let i = 0; i < len; i += 1) {
    if (keys[aStart + i] !== keys[bStart + i]) return false;
  }
  return true;
}

function encodeKeysWithoutRange(keys: readonly string[], dropStart: number, dropEnd: number): string {
  let out = '';
  for (let i = 0; i < keys.length; i += 1) {
    if (i >= dropStart && i < dropEnd) continue;
    const key = keys[i]!;
    out += `${key.length}:${key}`;
  }
  return out;
}

/**
 * Sound delta-debugging (ddmin) trace minimizer with two measured pruning optimizations:
 * 1. Equal-chunk skipping: if adjacent chunks have identical element keys, removing the second
 *    produces the exact same candidate trace as removing the first, so it is skipped without
 *    allocating or invoking the oracle.
 * 2. Exact-trace caching: skips re-evaluating any candidate whose exact serialized key sequence
 *    was already checked in an earlier pass.
 *
 * Neither optimization assumes oracle monotonicity; every returned trace is verified failing.
 */
function encodeBlockKey<T>(block: readonly T[], keyOf: (item: T) => string): string {
  let out = '';
  for (const item of block) {
    const k = keyOf(item);
    out += `${k.length}:${k}`;
  }
  return out;
}

function validateMaxOracleCalls(value: number): number {
  if (value !== Number.POSITIVE_INFINITY && (!Number.isInteger(value) || value < 1)) {
    throw new RangeError('maxOracleCalls must be a positive integer or Infinity');
  }
  return value;
}

function minimizeFailingTraceCore<T>(
  trace: readonly T[],
  isFailure: (candidate: readonly T[]) => boolean,
  keyOf: (item: T) => string,
  options: MinimizeTraceOptions,
  skipInitialCheck: boolean,
): MinimizeTraceResult<T> {
  const skipEqualChunks = options.skipEqualChunks ?? true;
  const cacheTestedTraces = options.cacheTestedTraces ?? true;
  const maxOracleCalls = validateMaxOracleCalls(options.maxOracleCalls ?? 5000);

  if (!skipInitialCheck && !isFailure(trace)) {
    throw new Error('minimizeFailingTrace requires an initially failing trace');
  }

  let current = [...trace];
  let currentKeys = current.map(keyOf);
  let oracleCalls = skipInitialCheck ? 0 : 1;
  let skippedEqualChunks = 0;
  let skippedCachedTraces = 0;
  let hitCallCap = false;

  const testedCache = cacheTestedTraces ? new Map<string, boolean>() : null;
  if (testedCache) {
    testedCache.set(encodeKeysWithoutRange(currentKeys, -1, -1), true);
  }

  let n = 2;
  while (current.length >= 2) {
    const chunkSize = Math.ceil(current.length / n);
    let reduced = false;
    let prevStart = -1;
    let prevEnd = -1;

    for (let i = 0; i < n; i += 1) {
      const start = i * chunkSize;
      if (start >= current.length) break;
      const end = Math.min(current.length, start + chunkSize);

      if (skipEqualChunks && prevStart >= 0 && chunksHaveEqualKeys(currentKeys, prevStart, prevEnd, start, end)) {
        skippedEqualChunks += 1;
        prevStart = start;
        prevEnd = end;
        continue;
      }
      prevStart = start;
      prevEnd = end;

      const cacheKey = testedCache ? encodeKeysWithoutRange(currentKeys, start, end) : '';
      if (testedCache) {
        const cached = testedCache.get(cacheKey);
        if (cached !== undefined) {
          skippedCachedTraces += 1;
          if (cached) {
            current = current.slice(0, start).concat(current.slice(end));
            currentKeys = currentKeys.slice(0, start).concat(currentKeys.slice(end));
            n = Math.max(2, n - 1);
            reduced = true;
            break;
          }
          continue;
        }
      }

      if (oracleCalls >= maxOracleCalls) {
        hitCallCap = true;
        return {
          minimized: current,
          originalLength: trace.length,
          oracleCalls,
          skippedEqualChunks,
          skippedCachedTraces,
          hitCallCap,
        };
      }

      const candidate = current.slice(0, start).concat(current.slice(end));
      oracleCalls += 1;
      const failed = isFailure(candidate);
      if (testedCache) testedCache.set(cacheKey, failed);

      if (failed) {
        current = candidate;
        currentKeys = currentKeys.slice(0, start).concat(currentKeys.slice(end));
        n = Math.max(2, n - 1);
        reduced = true;
        break;
      }
    }

    if (!reduced) {
      if (n >= current.length) break;
      n = Math.min(current.length, n * 2);
    }
  }

  return {
    minimized: current,
    originalLength: trace.length,
    oracleCalls,
    skippedEqualChunks,
    skippedCachedTraces,
    hitCallCap,
  };
}

export function minimizeFailingTrace<T>(
  trace: readonly T[],
  isFailure: (candidate: readonly T[]) => boolean,
  keyOf: (item: T) => string,
  options: MinimizeTraceOptions = {},
): MinimizeTraceResult<T> {
  return minimizeFailingTraceCore(trace, isFailure, keyOf, options, false);
}

export interface HierarchicalMinimizeResult<T> extends MinimizeTraceResult<T> {
  readonly coarseLength: number;
  readonly coarseOracleCalls: number;
}

/**
 * Two-stage hierarchical delta debugging:
 * Stage 1 drops coarse contiguous groups (e.g., frame blocks/fault phases) via sound ddmin.
 * Stage 2 refines the surviving trace at single-element granularity with equal-chunk skipping & caching.
 */
export function minimizeHierarchicalTrace<T>(
  trace: readonly T[],
  isFailure: (candidate: readonly T[]) => boolean,
  keyOf: (item: T) => string,
  groupKeyOf: (item: T) => string,
  options: MinimizeTraceOptions = {},
): HierarchicalMinimizeResult<T> {
  const maxOracleCalls = validateMaxOracleCalls(options.maxOracleCalls ?? 5000);
  if (!isFailure(trace)) {
    throw new Error('minimizeHierarchicalTrace requires an initially failing trace');
  }

  // Group contiguous items with the same group key into coarse blocks.
  const blocks: T[][] = [];
  let prevGroup: string | null = null;
  for (const item of trace) {
    const gk = groupKeyOf(item);
    if (prevGroup !== null && gk === prevGroup && blocks.length > 0) {
      blocks[blocks.length - 1]!.push(item);
    } else {
      blocks.push([item]);
      prevGroup = gk;
    }
  }

  const flatten = (bs: readonly (readonly T[])[]): T[] => {
    const out: T[] = [];
    for (const b of bs) {
      for (const item of b) out.push(item);
    }
    return out;
  };

  let callsUsed = 1;
  let coarseOracleCalls = 0;
  let coarseSkippedEqual = 0;
  let coarseSkippedCached = 0;
  let coarseHitCap = false;
  let coarseBlocks: T[][] = blocks;

  if (blocks.length >= 2 && (maxOracleCalls === Number.POSITIVE_INFINITY || maxOracleCalls - callsUsed > 0)) {
    const coarseBudget =
      maxOracleCalls === Number.POSITIVE_INFINITY ? Number.POSITIVE_INFINITY : maxOracleCalls - callsUsed;
    const coarseRes = minimizeFailingTraceCore(
      blocks,
      (candBlocks) => {
        const flat = flatten(candBlocks);
        return flat.length > 0 && isFailure(flat);
      },
      (block) => encodeBlockKey(block, keyOf),
      { ...options, maxOracleCalls: coarseBudget },
      true,
    );
    coarseBlocks = coarseRes.minimized;
    coarseOracleCalls = coarseRes.oracleCalls;
    coarseSkippedEqual = coarseRes.skippedEqualChunks;
    coarseSkippedCached = coarseRes.skippedCachedTraces;
    coarseHitCap = coarseRes.hitCallCap;
    callsUsed += coarseRes.oracleCalls;
  }

  const coarseTrace = flatten(coarseBlocks);
  const remainingBudget =
    maxOracleCalls === Number.POSITIVE_INFINITY ? Number.POSITIVE_INFINITY : maxOracleCalls - callsUsed;

  if (remainingBudget <= 0 || coarseTrace.length < 2) {
    return {
      minimized: coarseTrace,
      originalLength: trace.length,
      coarseLength: coarseTrace.length,
      coarseOracleCalls,
      oracleCalls: callsUsed,
      skippedEqualChunks: coarseSkippedEqual,
      skippedCachedTraces: coarseSkippedCached,
      hitCallCap: coarseHitCap || (remainingBudget <= 0 && coarseTrace.length >= 2),
    };
  }

  const fineRes = minimizeFailingTraceCore(
    coarseTrace,
    isFailure,
    keyOf,
    { ...options, maxOracleCalls: remainingBudget },
    true,
  );

  return {
    minimized: fineRes.minimized,
    originalLength: trace.length,
    coarseLength: coarseTrace.length,
    coarseOracleCalls,
    oracleCalls: callsUsed + fineRes.oracleCalls,
    skippedEqualChunks: coarseSkippedEqual + fineRes.skippedEqualChunks,
    skippedCachedTraces: coarseSkippedCached + fineRes.skippedCachedTraces,
    hitCallCap: coarseHitCap || fineRes.hitCallCap,
  };
}

export interface CorpusGenomeMetadata {
  readonly playerCount?: 2 | 3 | 4 | undefined;
  readonly delay?: number | undefined;
  readonly lossRate?: number | undefined;
  readonly jitterFrames?: number | undefined;
  readonly baseLatencyFrames?: number | undefined;
  readonly directedProfile?: 'uniform' | 'micro_nudge' | 'burst_jitter' | undefined;
}

export interface CorpusFailureEntry extends CorpusGenomeMetadata {
  readonly seed: number;
  readonly scenario: string;
  readonly note: string;
}

/** Formats a minimized DST failure into an entry ready to append to tests/dst/historical-corpus.json. */
export function formatCorpusEntry(
  seed: number,
  scenario: string,
  reason: string,
  minimizedLength: number,
  genome: CorpusGenomeMetadata = {},
): CorpusFailureEntry {
  const cleanReason = reason.replace(/\s+/g, ' ').trim().slice(0, 120);
  const entry: CorpusFailureEntry = {
    seed,
    scenario,
    note: `Minimized witness (${minimizedLength} steps): ${cleanReason}`,
    ...(genome.playerCount !== undefined ? { playerCount: genome.playerCount } : {}),
    ...(genome.delay !== undefined ? { delay: genome.delay } : {}),
    ...(genome.lossRate !== undefined ? { lossRate: genome.lossRate } : {}),
    ...(genome.jitterFrames !== undefined ? { jitterFrames: genome.jitterFrames } : {}),
    ...(genome.baseLatencyFrames !== undefined ? { baseLatencyFrames: genome.baseLatencyFrames } : {}),
    ...(genome.directedProfile !== undefined ? { directedProfile: genome.directedProfile } : {}),
  };
  return entry;
}
