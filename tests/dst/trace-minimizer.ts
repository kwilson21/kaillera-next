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
export function minimizeFailingTrace<T>(
  trace: readonly T[],
  isFailure: (candidate: readonly T[]) => boolean,
  keyOf: (item: T) => string,
  options: MinimizeTraceOptions = {},
): MinimizeTraceResult<T> {
  const skipEqualChunks = options.skipEqualChunks ?? true;
  const cacheTestedTraces = options.cacheTestedTraces ?? true;
  const maxOracleCalls = options.maxOracleCalls ?? 5000;
  if (maxOracleCalls !== Number.POSITIVE_INFINITY && (!Number.isInteger(maxOracleCalls) || maxOracleCalls < 1)) {
    throw new RangeError('maxOracleCalls must be a positive integer or Infinity');
  }

  if (!isFailure(trace)) {
    throw new Error('minimizeFailingTrace requires an initially failing trace');
  }

  let current = [...trace];
  let currentKeys = current.map(keyOf);
  let oracleCalls = 1;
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
