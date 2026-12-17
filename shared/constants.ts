/**
 * Locked ADR v3.1 constants (D10, D13, D18).
 * Single source of truth shared across worker/, web/, and tests/.
 */
export const MAX_PLAYERS = 4;
export const MAX_VISIBLE_RB = 7; // emulated frames
export const EDGE_STALL_DEPTH = 7; // emulated frames; input-tag edge = frame - delay - 7
export const RING_SLOTS = 12; // full-copy split-rdram (~102 MiB @ ~8.5 MiB/slot)

export const MIN_DELAY = 1;
export const MAX_DELAY = 12; // fixed per attempt; solo = 0
export const SOLO_DELAY = 0;

export const GGPO_SOFT_THROTTLE_OFFSET = 1; // frameAdv >= delay + 1
export const GGPO_HARD_THROTTLE_OFFSET = 2; // frameAdv >= delay + 2

export const REDUNDANCY_K = 8;
export const WIRE_VERSION = 2;
export const INPUT_WIRE_VERSION = 3;
export const INPUT_PACKET_MAGIC = 0x4b4e; // 'KN'

export const DISCONNECT_GRACE_S = 30;
export const SILENT_ROOM_GRACE_S = 300;
export const LOBBY_OWNER_GRACE_S = 5;
export const SAVED_MATCH_RETURN_S = 120;
export const SEAL_REPORT_DEADLINE_S = 3;
export const LOCKSTEP_ABSENT_BOUND_S = 5;

export const PAGE_HASH_RING_CHECKPOINTS = 5;
export const PAGE_HASH_SIZE_BYTES = 4096;
export const PAGE_HASH_RING_MAX_BYTES = 40960;

export const STICK_MIN = -128;
export const STICK_MAX = 127;

/** Fixed input-tag edge formula (D13, D18). */
export function inputTagEdge(frame: number, delay: number): number {
  return frame - delay - EDGE_STALL_DEPTH;
}
