import { GameModeSchema, RoomIdSchema, SfuProviderSchema } from '../../../shared/protocol/room-schemas.ts';
import { z } from '../../../shared/zod-jitless.ts';
import { CF_SESSION_ID_REGEX } from './room-do-types.ts';

export const AllocateRoomRequestSchema = z
  .object({
    roomId: RoomIdSchema,
    roomName: z.string().min(1).max(64),
    gameId: z.string().max(64).nullable().optional(),
    gameTitle: z.string().max(64).optional(),
    mode: GameModeSchema,
    listed: z.boolean(),
    hasPassword: z.boolean(),
    captureAllowed: z.boolean(),
    sfuProvider: SfuProviderSchema.optional(),
    passwordHash: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .nullable()
      .optional(),
    passwordSalt: z
      .string()
      .regex(/^[0-9a-f]{32}$/)
      .nullable()
      .optional(),
  })
  .strict();

export const RegisterSfuSessionSchema = z
  .object({
    sessionId: z.string().regex(CF_SESSION_ID_REGEX),
    slot: z.number().int().min(-1).max(3),
    pid: z.string().min(1).max(64),
    seatGeneration: z.number().int().min(0),
    attemptId: z.number().int().min(0),
  })
  .strict()
  .refine((d) => (d.slot === -1 && d.seatGeneration === 0) || (d.slot >= 0 && d.seatGeneration >= 1), {
    message: 'Invalid SFU session slot/seatGeneration pairing',
  });

export const VerifySfuSessionSchema = z
  .object({
    sessionId: z.string().regex(CF_SESSION_ID_REGEX),
    pid: z.string().min(1).max(64),
    slot: z.number().int().min(-1).max(3),
    seatGeneration: z.number().int().min(0),
    remoteSessionIds: z.array(z.string().regex(CF_SESSION_ID_REGEX)).max(8).optional(),
  })
  .strict()
  .refine((d) => (d.slot === -1 && d.seatGeneration === 0) || (d.slot >= 0 && d.seatGeneration >= 1), {
    message: 'Invalid SFU session slot/seatGeneration pairing',
  });

export const ValidateUploadScopeSchema = z
  .object({
    pid: z.string().min(1).max(64),
    seatGeneration: z.number().int().min(1),
    attemptId: z.number().int().min(0),
    tokenAttemptId: z.number().int().min(0).optional(),
    slot: z.number().int().min(0).max(3).optional(),
  })
  .strict();

export const VerifyMemberRequestSchema = z
  .object({
    pid: z.string().min(1).max(64).optional(),
    seatGeneration: z.number().int().min(1).optional(),
    tokenAttemptId: z.number().int().min(0).optional(),
    spectatorPid: z.string().min(1).max(64).optional(),
    forNewSfuSession: z.boolean().optional(),
    forSfuCredentials: z.boolean().optional(),
    forSfuProxy: z.boolean().optional(),
  })
  .strict();

export const UploadScopeResponseSchema = z.object({
  ok: z.boolean(),
  reason: z.string().nullable().optional(),
  slot: z.number().int().optional(),
  seatGeneration: z.number().int().optional(),
  attemptId: z.number().int().optional(),
  romSha256: z.string().nullable().optional(),
  sessionSaveHash: z.string().nullable().optional(),
  captureAllowed: z.boolean().optional(),
  allAttemptConsented: z.boolean().optional(),
  anyContributorWithdrawn: z.boolean().optional(),
});

export const VerifyMemberResponseSchema = z.object({
  ok: z.boolean(),
  reason: z.string().nullable().optional(),
  role: z.enum(['host', 'player', 'spectator']).optional(),
  slot: z.number().int().optional(),
  attemptId: z.number().int().optional(),
  pinnedSfuProvider: SfuProviderSchema.optional(),
  rateLimited: z.boolean().optional(),
  turnEligible: z.boolean().optional(),
});

export const VerifySfuSessionResponseSchema = z.object({
  ok: z.boolean(),
  reason: z.string().nullable().optional(),
});

export const EvictedSfuSessionSchema = z.object({
  sessionId: z.string(),
  mids: z.array(z.string()),
});

export const RecordSfuSessionMidsSchema = z
  .object({
    sessionId: z.string().regex(CF_SESSION_ID_REGEX),
    pid: z.string().min(1).max(64),
    slot: z.number().int().min(-1).max(3),
    seatGeneration: z.number().int().min(0),
    mids: z.array(z.string().min(1).max(64)).max(32),
  })
  .strict();

export const RecordSfuSessionMidsResponseSchema = z.object({
  ok: z.boolean(),
  reason: z.string().nullable().optional(),
});

export const RegisterSfuSessionResponseSchema = z.object({
  ok: z.boolean(),
  changed: z.boolean().optional(),
  rateLimited: z.boolean().optional(),
  reason: z.string().nullable().optional(),
  evictedSessions: z.array(EvictedSfuSessionSchema).optional(),
});

export const UpsertRoomResultSchema = z
  .object({
    accepted: z.boolean(),
    reason: z.enum(['accepted', 'removed-closed', 'stale-version']),
  })
  .strict();
