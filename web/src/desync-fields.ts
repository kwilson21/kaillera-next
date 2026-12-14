/**
 * Which game-state fields the desync detector flags when two peers' digests
 * for the same frame differ.
 *
 * A digest is one hash per field for one frame; the field ids mirror
 * `KN_FIELD_*` in build/kn_rollback/kn_hash_registry.h. The detector
 * (web/src/page/desync-detector.ts) builds and exchanges the digests and
 * emits the `desync-suspect` events; the decision of what to flag is here:
 *
 *   - If the peers disagree on the match phase, that alone is flagged and
 *     nothing else is compared for the frame: every other field would differ
 *     for the same reason.
 *   - Otherwise each differing field is flagged if it means something in the
 *     scene of that frame (stocks/battle headers/physics only in a battle,
 *     cursors/selections only on CSS, character_id/rng on CSS/SSS/battle,
 *     ft_buffer excluded) and it was not flagged in the last `dedupWindow` frames.
 */

/** The number of fields in a digest (`KN_FIELD_COUNT`). */
export const FIELD_COUNT = 21;
/** The id of the match-phase field (`KN_FIELD_MATCH_PHASE`). */
export const MATCH_PHASE_FIELD = 17;

/**
 * The player slot a per-player field belongs to, or null for a field of the
 * whole game. Fields 0-15 are four groups of four: stocks, character id,
 * character-select cursor and character-select choice, one per slot.
 */
export function slotForField(fid: number): number | null {
  if (fid <= 3) return fid;
  if (fid <= 7) return fid - 4;
  if (fid <= 11) return fid - 8;
  if (fid <= 15) return fid - 12;
  return null;
}

/** The name a field is reported under; per-player fields share one name. */
export function fieldName(fid: number): string {
  if (fid <= 3) return 'stocks';
  if (fid <= 7) return 'character_id';
  if (fid <= 11) return 'css_cursor';
  if (fid <= 15) return 'css_selected';
  if (fid === 16) return 'rng';
  if (fid === 17) return 'match_phase';
  if (fid === 18) return 'vs_battle_hdr';
  if (fid === 19) return 'physics_motion';
  return 'ft_buffer';
}

/**
 * Whether a difference in this field means anything in the current scene.
 * Stocks and the battle-only fields (18-19) hold leftovers outside a battle,
 * `ft_buffer` (20) contains unhashed/pointer-adjacent noise and is excluded,
 * character-select fields (8-15) only apply on CSS, and character_id (4-7)
 * plus rng (16) only apply during CSS, stage select, or battle.
 */
export function fieldEligibleInPhase(
  fid: number,
  phase: number,
  battleScene: number,
  cssScene: number,
  stageScene: number,
): boolean {
  if (fid === 20) return false;
  if (fid <= 3 || fid === 18 || fid === 19) return phase === battleScene;
  if (8 <= fid && fid <= 15) return phase === cssScene;
  if ((4 <= fid && fid <= 7) || fid === 16) return phase === cssScene || phase === stageScene || phase === battleScene;
  return true;
}

/**
 * The fields to flag for one pair of digests of frame `frame`.
 *
 * @param ha, hb        the two peers' hashes, indexed by field id
 * @param phase         the scene the digests' frame was in (read from the
 *                      digest, which is a rollback window old; unused when
 *                      the peers disagree on the match phase)
 * @param lastFlagged   the frame each field was last flagged on, -1 if never
 * @param dedupWindow   frames a flagged field stays quiet for
 * @param battleScene, cssScene, stageScene   the game's own scene numbers for
 *                      a match, character select, and stage select
 *                      (web/src/address-maps.ts)
 */
export function fieldsToFlag(
  ha: number[],
  hb: number[],
  phase: number,
  frame: number,
  lastFlagged: number[],
  dedupWindow: number,
  battleScene: number,
  cssScene: number,
  stageScene: number,
): number[] {
  if (ha[17] !== hb[17]) return [17];
  const flagged: number[] = [];
  let fid = 0;
  while (fid < 21) {
    if (
      fid !== 17 &&
      ha[fid] !== hb[fid] &&
      fieldEligibleInPhase(fid, phase, battleScene, cssScene, stageScene) &&
      (lastFlagged[fid]! < 0 || frame - lastFlagged[fid]! >= dedupWindow)
    ) {
      flagged.push(fid);
    }
    fid = fid + 1;
  }
  return flagged;
}
