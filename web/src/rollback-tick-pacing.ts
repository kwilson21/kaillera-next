// Leave room between forward dispatches even when several 60 Hz slots are due.
const MIN_FORWARD_GAP_MS = 10;
const CLOCK_TOLERANCE_MS = 0.25;

//@ ensures now + 0.25 < deadline ==> !\result
//@ ensures \result ==> now + 0.25 >= lastForwardAt + 10
export function tickDue(now: number, deadline: number, lastForwardAt: number): boolean {
  const readyAt = now + CLOCK_TOLERANCE_MS;
  return readyAt >= deadline && readyAt >= lastForwardAt + MIN_FORWARD_GAP_MS;
}
