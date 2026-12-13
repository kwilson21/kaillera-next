/**
 * Pure v2 Play roster view-model (Stage 1 Slice 3).
 *
 * Converts room players, spectators, owner identity, and local player identity into a canonical
 * 4-slot + spectator structure with zero DOM dependencies.
 */

export const MAX_ROSTER_SLOTS = 4;

const FLAIR_NAME_RE = /\b(a21|agent[- ]?21|atwenty0ne)\b/i;

export type RosterInputType = 'keyboard' | 'gamepad';
export type RosterDeviceType = 'desktop' | 'mobile';

export interface RosterPlayerInput {
  readonly id: string;
  readonly slot: number;
  readonly name: string;
  readonly romReady?: boolean;
  readonly connected?: boolean;
  readonly inputType?: RosterInputType | undefined;
  readonly deviceType?: RosterDeviceType | undefined;
}

export interface RosterSpectatorInput {
  readonly id: string;
  readonly name: string;
}

export interface BuildRosterViewInput {
  readonly players: readonly RosterPlayerInput[];
  readonly spectators: readonly RosterSpectatorInput[];
  readonly spectatorCount?: number | undefined;
  readonly ownerId: string | null;
  readonly selfId: string | null;
  readonly canClaim?: boolean | undefined;
}

export interface RosterSlotView {
  readonly slot: number;
  readonly occupied: boolean;
  readonly id: string | null;
  readonly name: string;
  readonly displayName: string;
  readonly romReady: boolean;
  readonly connected: boolean;
  readonly isHost: boolean;
  readonly isSelf: boolean;
  readonly flair: boolean;
  readonly inputType: RosterInputType;
  readonly deviceType: RosterDeviceType;
}

export interface RosterSpectatorView {
  readonly id: string;
  readonly name: string;
  readonly displayName: string;
  readonly isHost: boolean;
  readonly isSelf: boolean;
}

export interface RosterView {
  readonly slots: readonly RosterSlotView[];
  readonly spectators: readonly RosterSpectatorView[];
  readonly occupiedCount: number;
  readonly readyCount: number;
  readonly spectatorCount: number;
}

function emptySlot(slot: number): RosterSlotView {
  return {
    slot,
    occupied: false,
    id: null,
    name: 'Open',
    displayName: 'Open',
    romReady: false,
    connected: false,
    isHost: false,
    isSelf: false,
    flair: false,
    inputType: 'keyboard',
    deviceType: 'desktop',
  };
}

/**
 * Builds an invariant-enforcing roster view:
 * - Always 4 slots ordered `0..3`
 * - A person (`id`) appears at most once across all slots and spectators
 * - `isSelf` appears at most once across slots + spectators
 * - `isHost` appears exactly once whenever `ownerId` is present (in a slot or watching as a spectator)
 */
export function buildRosterView(input: BuildRosterViewInput): RosterView {
  const slots: RosterSlotView[] = [];
  for (let i = 0; i < MAX_ROSTER_SLOTS; i += 1) {
    slots.push(emptySlot(i));
  }

  const seenIds = new Set<string>();
  let occupiedCount = 0;
  let readyCount = 0;

  for (const player of input.players) {
    if (player.id === '' || seenIds.has(player.id)) continue;
    if (!Number.isInteger(player.slot) || player.slot < 0 || player.slot >= MAX_ROSTER_SLOTS) continue;
    if (slots[player.slot]?.occupied) continue;

    seenIds.add(player.id);
    const isHost = input.ownerId !== null && player.id === input.ownerId;
    const isSelf = input.selfId !== null && player.id === input.selfId;
    const romReady = Boolean(player.romReady);
    slots[player.slot] = {
      slot: player.slot,
      occupied: true,
      id: player.id,
      name: player.name,
      displayName: isHost ? `${player.name} (host)` : player.name,
      romReady,
      connected: player.connected ?? true,
      isHost,
      isSelf,
      flair: FLAIR_NAME_RE.test(player.name),
      inputType: player.inputType ?? 'keyboard',
      deviceType: player.deviceType ?? 'desktop',
    };
    occupiedCount += 1;
    if (romReady) readyCount += 1;
  }

  const spectators: RosterSpectatorView[] = [];
  for (const spec of input.spectators) {
    if (spec.id === '' || seenIds.has(spec.id)) continue;
    seenIds.add(spec.id);
    const isHost = input.ownerId !== null && spec.id === input.ownerId;
    const isSelf = input.selfId !== null && spec.id === input.selfId;
    spectators.push({
      id: spec.id,
      name: spec.name,
      displayName: isHost ? `${spec.name} (host)` : spec.name,
      isHost,
      isSelf,
    });
  }

  return {
    slots,
    spectators,
    occupiedCount,
    readyCount,
    spectatorCount: input.spectatorCount ?? spectators.length,
  };
}

/** Formats the spectator summary line identically to prod (`Watching: a, b` or `''`). */
export function formatSpectatorLine(spectators: readonly RosterSpectatorView[]): string {
  if (spectators.length === 0) return '';
  const names: string[] = [];
  for (const s of spectators) names.push(s.displayName);
  return `Watching: ${names.join(', ')}`;
}
