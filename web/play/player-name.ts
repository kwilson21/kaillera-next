/**
 * Pure player-name normalization and validation matching prod/worker contracts (Stage 1 Slice 3).
 *
 * Rules mirrored from `shared/protocol/room-schemas.ts` (`PlayerNameSchema`: min 1, max 24),
 * `worker/src/auth/admin.ts` (`sanitizeUserText`), `worker/src/do/room-do.ts` (default `'Player'`),
 * and `server/src/api/signaling.py` (`_sanitize_str`: NFKC, strip C/format/bidi, strip `<>`,
 * collapse whitespace, trim, truncate to 24), with post-truncation trim so normalization is strictly idempotent.
 */

export const DEFAULT_PLAYER_NAME = 'Player';
export const PLAYER_NAME_MAX_LENGTH = 24;

function stripControlFormatAndAngles(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, '').replace(/[<>]/g, '');
}

function truncateCleanly(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  let end = maxLen;
  // Never leave a dangling UTF-16 high surrogate at the truncation boundary.
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) {
    end -= 1;
  }
  return text.slice(0, end).trim();
}

function sanitizeWithoutFallback(raw: string | null | undefined): string {
  if (raw === null || raw === undefined) return '';
  // Strip Cc/Cf/Cs before NFKC so format chars (e.g. ZWSP in `e\u200b\u0301`) cannot block NFC composition,
  // then strip again after NFKC so fullwidth angle brackets (`＜＞`) or compatibility expansions cannot survive.
  const preStripped = stripControlFormatAndAngles(raw);
  const nfkc = preStripped.normalize('NFKC');
  const postStripped = stripControlFormatAndAngles(nfkc);
  const collapsed = postStripped.replace(/\s+/g, ' ').trim();
  return truncateCleanly(collapsed, PLAYER_NAME_MAX_LENGTH);
}

/**
 * Normalizes any raw player name into a valid, idempotent 1..24 char display name.
 * Never returns an empty string (falls back to `'Player'`).
 */
export function normalizePlayerName(raw: string | null | undefined): string {
  const cleaned = sanitizeWithoutFallback(raw);
  return cleaned.length > 0 ? cleaned : DEFAULT_PLAYER_NAME;
}

export interface PlayerNameValidation {
  readonly valid: boolean;
  readonly normalized: string;
  readonly isDefault: boolean;
}

/** Validates user-entered name text and reports whether it resolves to the default nudge name. */
export function validatePlayerName(raw: string | null | undefined): PlayerNameValidation {
  const cleaned = sanitizeWithoutFallback(raw);
  const normalized = cleaned.length > 0 ? cleaned : DEFAULT_PLAYER_NAME;
  return {
    valid: cleaned.length > 0,
    normalized,
    isDefault: normalized.toLowerCase() === 'player',
  };
}

/** Prod gentle nudge (`play.js` `updateNameHint`): true when name is `'Player'` (case-insensitive). */
export function shouldShowNameHint(name: string | null | undefined): boolean {
  if (name === null || name === undefined) return false;
  const trimmed = name.trim();
  return trimmed.length > 0 && trimmed.toLowerCase() === 'player';
}
