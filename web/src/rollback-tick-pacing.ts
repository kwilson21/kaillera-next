// Leave time for browser work after a completed frame when several slots are due.
const MIN_FORWARD_GAP_MS = 6;
const CLOCK_TOLERANCE_MS = 0.25;

// Computes the wall-clock threshold for the local benchmark.
//@ skip
export function tickEligibleAt(deadline: number, lastForwardAt: number): number {
  return Math.max(deadline, lastForwardAt + MIN_FORWARD_GAP_MS) - CLOCK_TOLERANCE_MS;
}

//@ ensures now + 0.25 < deadline ==> !\result
//@ ensures \result ==> now + 0.25 >= lastForwardAt + 6
export function tickDue(now: number, deadline: number, lastForwardAt: number): boolean {
  const readyAt = now + CLOCK_TOLERANCE_MS;
  return readyAt >= deadline && readyAt >= lastForwardAt + MIN_FORWARD_GAP_MS;
}
