/** Automatic retries before the guest is asked. */
export const MAX_RETRIES = 3;

/**
 * After a wait ended badly: `retry` asks again automatically after a pause;
 * `stalled` means automatic retries are exhausted and the guest decides.
 */
export type RetryVerdict = 'retry' | 'stalled';

export function afterChannelClosed(retries: number): RetryVerdict {
  if (retries <= MAX_RETRIES) return 'retry';
  return 'stalled';
}

export function afterResumeTimedOut(retries: number): RetryVerdict {
  if (retries <= MAX_RETRIES) return 'retry';
  return 'stalled';
}

/**
 * Verdict for a chunk of `bytes` arriving after `received`.
 * - `tooLarge`: exceeds `maxSize` (`128 MiB`)
 * - `overHeader`: exceeds `headerSize` by > 10% (checked in integer arithmetic)
 */
export type ChunkVerdict = 'accept' | 'tooLarge' | 'overHeader';

export function chunkVerdict(received: number, bytes: number, headerSize: number, maxSize: number): ChunkVerdict {
  const total = received + bytes;
  if (total > maxSize) return 'tooLarge';
  if (headerSize >= 0 && total * 10 > headerSize * 11) return 'overHeader';
  return 'accept';
}

/**
 * Verdict for an incoming ROM header.
 * - `tooLarge`: exceeds `maxSize` (`128 MiB`)
 * - `restart`: host is sending a different file from the one partly received
 * - `keep`: carry on / resume
 */
export type HeaderVerdict = 'keep' | 'restart' | 'tooLarge';

export function headerVerdict(size: number, maxSize: number, hadHeader: boolean, sameFile: boolean): HeaderVerdict {
  if (size > maxSize) return 'tooLarge';
  if (hadHeader && !sameFile) return 'restart';
  return 'keep';
}
