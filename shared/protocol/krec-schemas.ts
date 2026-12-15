import { z } from '../zod-jitless.ts';
import { AttemptIdSchema, FrameSchema, N64InputTupleSchema, Sha256HexSchema, SlotSchema } from './control-schemas.ts';

/**
 * Three R2 lifecycles (ADR v3.1 D15):
 *  1. diagnostics/ — mismatch-only, never ML, 7d/180d retention
 *  2. training/    — all-player consent + withdrawal re-check + per-receiver arrival timestamps
 *  3. shared/      — player-initiated full-run replays, all-player consent, 30d retention, cold-boot only
 */
export const KrecLifecycleSchema = z.enum(['diagnostics', 'training', 'shared']);
export type KrecLifecycle = z.infer<typeof KrecLifecycleSchema>;

export const TrainingArrivalSampleSchema = z
  .object({
    slot: SlotSchema,
    frame: FrameSchema,
    input: N64InputTupleSchema,
    receivedAtMs: z.number().int().min(0),
    emulatedFrameAtArrival: FrameSchema,
  })
  .strict();

export const KrecMarkerSchema = z
  .object({
    kind: z.enum(['rollback', 'stall', 'resync']),
    frame: FrameSchema,
    detail: z.string().max(128).optional(),
  })
  .strict();

export const KrecHeaderSchema = z
  .object({
    schemaVersion: z.literal(2),
    lifecycle: KrecLifecycleSchema,
    matchId: z
      .string()
      .min(1)
      .max(128)
      .refine((v) => v !== '.' && v !== '..' && !v.includes('..') && !/[/\\\0]/.test(v), {
        message: 'matchId must be a safe path segment',
      }),
    attemptId: AttemptIdSchema,
    coreBuildId: Sha256HexSchema,
    romSha256: Sha256HexSchema,
    /** Content-addressed session save bytes co-uploaded for diagnostics/ & shared/ (D15). */
    sessionSaveHash: Sha256HexSchema.nullable(),
    delay: z.number().int().min(0).max(12),
    playerCount: z.number().int().min(1).max(4),
    coldBoot: z.boolean(),
    allPlayersConsented: z.boolean(),
    checkpointHashMode: z.enum(['split', 'combined']).optional(),
    createdAtIso: z.string().datetime(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if ((val.lifecycle === 'training' || val.lifecycle === 'shared') && !val.allPlayersConsented) {
      ctx.addIssue({
        code: 'custom',
        path: ['allPlayersConsented'],
        message: `Lifecycle "${val.lifecycle}" requires allPlayersConsented=true (D15)`,
      });
    }
    if (val.lifecycle === 'shared' && !val.coldBoot) {
      ctx.addIssue({
        code: 'custom',
        path: ['coldBoot'],
        message: 'Lifecycle "shared" requires coldBoot=true (D15)',
      });
    }
  });

export const TrainingChunkManifestSchema = z
  .object({
    schemaVersion: z.literal(2),
    matchId: z.string().min(1).max(128),
    attemptId: AttemptIdSchema,
    segment: z.string().min(1).max(64),
    slot: SlotSchema,
    romSha256: Sha256HexSchema,
    contributorIds: z.array(z.string().min(1).max(128)).min(1).max(4),
    samples: z.array(TrainingArrivalSampleSchema).min(1).max(36000),
  })
  .strict();

export type KrecHeader = z.infer<typeof KrecHeaderSchema>;
export type TrainingChunkManifest = z.infer<typeof TrainingChunkManifestSchema>;
