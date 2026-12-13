import type { RoomView } from '../../shared/protocol/room-schemas.ts';

export const RETURNED_TO_LOBBY_TOAST = 'Returned to lobby';

export function formatMatchStartedToast(attemptId: number): string {
  return `Match #${attemptId} started`;
}

function collectParticipants(view: RoomView) {
  const seats = new Map<string, string>();
  const specs = new Map<string, string>();
  const all = new Map<string, string>();
  for (const seat of view.seats) {
    if (seat.pid === null) continue;
    const name = seat.name ?? `P${seat.slot + 1}`;
    seats.set(seat.pid, name);
    all.set(seat.pid, name);
  }
  if (view.spectators) {
    for (const spec of view.spectators) {
      const name = spec.name ?? 'Spectator';
      specs.set(spec.pid, name);
      if (!all.has(spec.pid)) all.set(spec.pid, name);
    }
  }
  return { seats, specs, all };
}

/**
 * Pure diff of authoritative `RoomView` snapshots into human-readable lifecycle toasts:
 * `{name} joined`, `{name} left`, `{name} is watching`.
 * Ignores initial snapshot (`prevView === null`), self (`pid === localPid`), and seat<->spectator transitions.
 */
export function diffRoomLifecycleToasts(
  prevView: RoomView | null,
  nextView: RoomView,
  localPid: string | null,
): readonly string[] {
  if (!prevView) return [];
  const prev = collectParticipants(prevView);
  const next = collectParticipants(nextView);
  const toasts: string[] = [];
  for (const [pid, name] of next.seats) {
    if (pid === localPid || prev.all.has(pid)) continue;
    toasts.push(`${name} joined`);
  }
  for (const [pid, name] of next.specs) {
    if (pid === localPid || prev.all.has(pid) || next.seats.has(pid)) continue;
    toasts.push(`${name} is watching`);
  }
  for (const [pid, name] of prev.all) {
    if (pid === localPid || next.all.has(pid)) continue;
    toasts.push(`${name} left`);
  }
  return toasts;
}

/** Pure diff of match lifecycle state changes (`Match #${attemptId} started`, `Returned to lobby`). */
export function diffMatchStateToast(prevView: RoomView | null, nextView: RoomView): string | null {
  if (!prevView) return null;
  if (
    nextView.state === 'playing' &&
    nextView.attemptId > 0 &&
    (prevView.state !== 'playing' || nextView.attemptId !== prevView.attemptId)
  ) {
    return formatMatchStartedToast(nextView.attemptId);
  }
  if (prevView.state === 'playing' && nextView.state === 'lobby') {
    return RETURNED_TO_LOBBY_TOAST;
  }
  return null;
}
