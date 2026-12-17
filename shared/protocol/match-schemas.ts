import { MAX_DELAY, MAX_PLAYERS } from '../constants.ts';
import { z } from '../zod-jitless.ts';
import { AttemptIdSchema, FrameSchema, Sha256HexSchema, SlotSchema } from './control-schemas.ts';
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
