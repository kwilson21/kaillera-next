/** Escalation capture/transfer reservations. A slot has at most one live
 * operation, even after its caller is replaced or cancelled. Individual
 * recipients release as their own transfer settles; token checks prevent an
 * old broadcast's finalizer releasing a newer retry. */
import type { RecoveryAttempt } from './recovery-delivery.ts';

export const createRecoveryTransferPool = () => {
  const reservations = new Map<number, RecoveryAttempt>();
  const release = (attempts: readonly RecoveryAttempt[], sid: string | null = null): void => {
    for (const attempt of attempts) {
      if ((sid === null || attempt.sid === sid) && reservations.get(attempt.slot) === attempt)
        reservations.delete(attempt.slot);
    }
  };
  const run = async <T>(
    attempts: readonly RecoveryAttempt[],
    work: (accepted: readonly RecoveryAttempt[]) => Promise<T>,
    busy: (rejected: readonly RecoveryAttempt[]) => T,
  ): Promise<T> => {
    const accepted: RecoveryAttempt[] = [];
    const rejected: RecoveryAttempt[] = [];
    for (const attempt of attempts) {
      if (reservations.has(attempt.slot)) rejected.push(attempt);
      else {
        reservations.set(attempt.slot, attempt);
        accepted.push(attempt);
      }
    }
    try {
      if (attempts.length && !accepted.length) return busy(rejected);
      if (rejected.length) busy(rejected);
      return await work(accepted);
    } finally {
      release(accepted);
    }
  };
  return { run, release, size: (): number => reservations.size };
};
