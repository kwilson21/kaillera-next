import { MAX_DELAY, MAX_PLAYERS } from '../constants.ts';
import { z } from '../zod-jitless.ts';
import { AttemptIdSchema, FrameSchema, Sha256HexSchema, SlotSchema } from './control-schemas.ts';
import { KrecHeaderSchema } from './krec-schemas.ts';
import { GameModeSchema, RoomIdSchema } from './room-schemas.ts';

export const RoomMatchStatusSchema = z.enum(['playing', 'settled', 'ended']);
export type RoomMatchStatus = z.infer<typeof RoomMatchStatusSchema>;

export const RoomMatchPlayerSchema = z
  .object({
    slot: SlotSchema,
    name: z.string().max(24).nullable(),
  })
  .strict();

export type RoomMatchPlayer = z.infer<typeof RoomMatchPlayerSchema>;

export const RoomMatchSummarySchema = z
  .object({
    attemptId: AttemptIdSchema,
    matchId: z.string().min(1).max(128),
    mode: GameModeSchema,
    delay: z.number().int().min(0).max(MAX_DELAY),
    gameId: z.string().max(64).nullable(),
    gameTitle: z.string().max(64).nullable(),
    romSha256: Sha256HexSchema.nullable(),
    romName: z.string().max(128).nullable(),
    players: z.array(RoomMatchPlayerSchema).max(MAX_PLAYERS),
    startedAtMs: z.number().int().min(0),
    endedAtMs: z.number().int().min(0).nullable(),
    status: RoomMatchStatusSchema,
    winnerSlot: SlotSchema.nullable(),
    finalFrame: FrameSchema.nullable(),
    krecAvailable: z.boolean(),
    krecUnavailableReason: z.string().max(160).nullable().optional(),
  })
  .strict();

export type RoomMatchSummary = z.infer<typeof RoomMatchSummarySchema>;

export const RoomMatchesResponseSchema = z
  .object({
    roomId: RoomIdSchema,
    matches: z.array(RoomMatchSummarySchema),
  })
  .strict();

export type RoomMatchesResponse = z.infer<typeof RoomMatchesResponseSchema>;

export const StoredRoomMatchSchema = z
  .object({
    attemptId: AttemptIdSchema,
    matchId: z.string().min(1).max(128),
    mode: GameModeSchema,
    delay: z.number().int().min(0).max(MAX_DELAY),
    gameId: z.string().max(64).nullable(),
    gameTitle: z.string().max(64).nullable(),
    romSha256: Sha256HexSchema.nullable(),
    romName: z.string().max(128).nullable(),
    players: z.array(RoomMatchPlayerSchema).max(MAX_PLAYERS),
    startedAtMs: z.number().int().min(0),
    endedAtMs: z.number().int().min(0).nullable(),
    status: RoomMatchStatusSchema,
    winnerSlot: SlotSchema.nullable(),
    finalFrame: FrameSchema.nullable(),
    krecObjectKey: z.string().max(256).nullable(),
    krecReady: z.boolean(),
    krecReason: z.string().max(160).nullable(),
    allPlayersConsented: z.boolean(),
    coldBoot: z.boolean(),
  })
  .strict();

export type StoredRoomMatch = z.infer<typeof StoredRoomMatchSchema>;

export const DoMatchesListResponseSchema = z.object({ matches: z.array(RoomMatchSummarySchema) }).strict();
export const MarkKrecUploadedRequestSchema = z
  .object({ objectKey: z.string().min(1).max(256), claimId: z.string().min(1).max(128).optional() })
  .strict();
export const ClaimKrecUploadRequestSchema = z
  .object({ claimId: z.string().min(1).max(128), release: z.boolean().optional() })
  .strict();
export const VerifyMatchMemberBodySchema = z
  .object({
    pid: z.string().min(1).max(64).optional(),
    seatGeneration: z.number().int().min(1).optional(),
    tokenAttemptId: z.number().int().min(0).optional(),
    spectatorPid: z.string().min(1).max(64).optional(),
  })
  .strict();
export const MarkKrecUploadedResponseSchema = z
  .object({
    ok: z.boolean(),
    objectKey: z.string(),
    deduplicated: z.boolean(),
    rejected: z.enum(['consent', 'cold-boot', 'not-found', 'in-progress']).optional(),
  })
  .strict();
export type MarkKrecUploadedResult = z.infer<typeof MarkKrecUploadedResponseSchema>;

export function initialKrecReason(mode: string, allPlayersConsented: boolean, coldBoot: boolean): string | null {
  if (mode === 'streaming') return 'Replay export is unavailable for streaming matches';
  if (!allPlayersConsented) return 'Requires all-player consent';
  return !coldBoot ? 'Replay export requires a cold-boot match' : null;
}

export function resolveKrecUnavailableReason(m: StoredRoomMatch): string | null {
  if (m.mode === 'streaming') return 'Replay export is unavailable for streaming matches';
  if (!m.allPlayersConsented) return m.krecReason ?? 'Requires all-player consent';
  if (!m.coldBoot) return 'Replay export requires a cold-boot match';
  if (m.krecReady && m.krecObjectKey !== null) return null;
  return m.krecReason;
}

export function toRoomMatchSummary(m: StoredRoomMatch): RoomMatchSummary {
  const krecAvailable = m.allPlayersConsented && m.coldBoot && m.krecReady && m.krecObjectKey !== null;
  const reason = resolveKrecUnavailableReason(m);
  const base: RoomMatchSummary = {
    attemptId: m.attemptId,
    matchId: m.matchId,
    mode: m.mode,
    delay: m.delay,
    gameId: m.gameId,
    gameTitle: m.gameTitle,
    romSha256: m.romSha256,
    romName: m.romName,
    players: m.players.map((p) => ({ slot: p.slot, name: p.name })),
    startedAtMs: m.startedAtMs,
    endedAtMs: m.endedAtMs,
    status: m.status,
    winnerSlot: m.winnerSlot,
    finalFrame: m.finalFrame,
    krecAvailable,
  };
  return reason !== null ? { ...base, krecUnavailableReason: reason } : base;
}

const KRC1_HEADER_BYTES = 400;
const KNREC_MAGIC = [0x4b, 0x4e, 0x52, 0x45, 0x43, 0x00, 0x00, 0x02] as const;
const LEGACY_KREC_MAGIC = [0x4b, 0x52, 0x45, 0x43, 0x32, 0x00, 0x00, 0x02] as const;
const KNREC_RECORD_BYTES = 11;
const KNREC_CHECKPOINT_BYTES = 12;
const textDecoder = new TextDecoder();

const RmgkMetaSchema = z.object({
  matchId: z.string().min(1).max(128),
  attemptId: AttemptIdSchema,
  romSha256: Sha256HexSchema,
  coreBuildId: Sha256HexSchema.optional(),
  sessionSaveHash: Sha256HexSchema.nullable().optional(),
});

export type ParsedKrecMetaResult =
  | {
      readonly ok: true;
      readonly attemptId: number;
      readonly matchId: string;
      readonly romSha256: string;
      readonly coreBuildId: string | undefined;
      readonly sessionSaveHash: string | null | undefined;
    }
  | { readonly ok: false; readonly error: string };

function matchesMagicAt(bytes: Uint8Array, expected: readonly number[]): boolean {
  if (bytes.byteLength < expected.length) return false;
  for (let i = 0; i < expected.length; i += 1) {
    if (bytes[i] !== expected[i]) return false;
  }
  return true;
}

function readNullEnd(bytes: Uint8Array, off: number, limit: number): number {
  while (off < limit && bytes[off] !== 0) off += 1;
  return off < limit ? off + 1 : -1;
}

function validateKrc1Records(bytes: Uint8Array, dv: DataView, limit: number): boolean {
  let off = KRC1_HEADER_BYTES;
  while (off < limit) {
    const type = bytes[off++];
    if (type === 0x12) {
      if (off + 2 > limit) return false;
      const len = dv.getUint16(off, true);
      off += 2;
      if (len > limit - off) return false;
      off += len;
    } else if (type === 0x08) {
      const nickEnd = readNullEnd(bytes, off, limit);
      if (nickEnd < 0) return false;
      const msgEnd = readNullEnd(bytes, nickEnd, limit);
      if (msgEnd < 0) return false;
      off = msgEnd;
    } else if (type === 0x14) {
      const nickEnd = readNullEnd(bytes, off, limit);
      if (nickEnd < 0 || nickEnd + 4 > limit) return false;
      off = nickEnd + 4;
    } else if (type === 0x16 || type === 0x17 || type === 0x18) {
      if (off + 4 > limit) return false;
      const len = dv.getUint32(off, true);
      off += 4;
      if (len > limit - off) return false;
      off += len;
    } else {
      return false;
    }
  }
  return off === limit;
}

/** Validates either `KRC1` (`RMGKMETA` trailer & record stream) or `KNREC` (`KrecHeader`) replay payloads. */
export function parseUploadedKrecMetadata(rawBytes: Uint8Array): ParsedKrecMetaResult {
  if (rawBytes.byteLength >= KRC1_HEADER_BYTES && textDecoder.decode(rawBytes.subarray(0, 4)) === 'KRC1') {
    const footer = 4 + 8;
    const minTrailer = 6 + 8 + footer;
    if (
      rawBytes.byteLength < KRC1_HEADER_BYTES + minTrailer ||
      textDecoder.decode(rawBytes.subarray(rawBytes.byteLength - 8)) !== 'RMGKEND1'
    ) {
      return { ok: false, error: 'KRC1 replay missing RMGKMETA trailer' };
    }
    const dv = new DataView(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength);
    const jsonLen = dv.getUint32(rawBytes.byteLength - footer, true);
    if (jsonLen > rawBytes.byteLength - KRC1_HEADER_BYTES - minTrailer) {
      return { ok: false, error: 'Malformed RMGKMETA trailer length' };
    }
    const jsonStart = rawBytes.byteLength - footer - jsonLen;
    const trailerStart = jsonStart - 8 - 6;
    if (
      rawBytes[trailerStart] !== 0x14 ||
      rawBytes[trailerStart + 1] !== 0 ||
      textDecoder.decode(rawBytes.subarray(jsonStart - 8, jsonStart)) !== 'RMGKMETA'
    ) {
      return { ok: false, error: 'Malformed RMGKMETA trailer header' };
    }
    if (!validateKrc1Records(rawBytes, dv, trailerStart)) {
      return { ok: false, error: 'Malformed KRC1 record stream' };
    }
    try {
      const parsed = RmgkMetaSchema.safeParse(
        JSON.parse(textDecoder.decode(rawBytes.subarray(jsonStart, jsonStart + jsonLen))),
      );
      if (!parsed.success) return { ok: false, error: 'Invalid RMGKMETA trailer metadata' };
      return {
        ok: true,
        attemptId: parsed.data.attemptId,
        matchId: parsed.data.matchId,
        romSha256: parsed.data.romSha256,
        coreBuildId: parsed.data.coreBuildId,
        sessionSaveHash: parsed.data.sessionSaveHash,
      };
    } catch {
      return { ok: false, error: 'Invalid JSON in RMGKMETA trailer' };
    }
  }

  if (
    rawBytes.byteLength >= 24 &&
    (matchesMagicAt(rawBytes, KNREC_MAGIC) || matchesMagicAt(rawBytes, LEGACY_KREC_MAGIC))
  ) {
    const dv = new DataView(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength);
    let off = 8;
    const headerLen = dv.getUint32(off, true);
    off += 4;
    if (off + headerLen + 12 > rawBytes.byteLength) return { ok: false, error: 'Truncated KNREC header' };
    try {
      const parsed = KrecHeaderSchema.safeParse(
        JSON.parse(textDecoder.decode(rawBytes.subarray(off, off + headerLen))),
      );
      if (!parsed.success) return { ok: false, error: 'Invalid KNREC header schema' };
      off += headerLen;
      const recordCount = dv.getUint32(off, true);
      off += 4;
      if (off + recordCount * KNREC_RECORD_BYTES + 8 > rawBytes.byteLength) {
        return { ok: false, error: 'Truncated KNREC records' };
      }
      off += recordCount * KNREC_RECORD_BYTES;
      const cpCount = dv.getUint32(off, true);
      off += 4;
      if (off + cpCount * KNREC_CHECKPOINT_BYTES + 4 > rawBytes.byteLength) {
        return { ok: false, error: 'Truncated KNREC checkpoints' };
      }
      off += cpCount * KNREC_CHECKPOINT_BYTES;
      const arrivalLen = dv.getUint32(off, true);
      off += 4;
      if (off + arrivalLen > rawBytes.byteLength) return { ok: false, error: 'Truncated KNREC arrival samples' };
      off += arrivalLen;
      if (off < rawBytes.byteLength) {
        if (off + 4 > rawBytes.byteLength) return { ok: false, error: 'Truncated KNREC marker length' };
        const markerLen = dv.getUint32(off, true);
        if (off + 4 + markerLen !== rawBytes.byteLength) return { ok: false, error: 'Corrupted KNREC markers' };
      }
      return {
        ok: true,
        attemptId: parsed.data.attemptId,
        matchId: parsed.data.matchId,
        romSha256: parsed.data.romSha256,
        coreBuildId: parsed.data.coreBuildId,
        sessionSaveHash: parsed.data.sessionSaveHash,
      };
    } catch {
      return { ok: false, error: 'Malformed KNREC payload' };
    }
  }

  return { ok: false, error: 'Unsupported or corrupted .krec format' };
}
