import { z } from '../zod-jitless.ts';
import { MAX_DELAY, MAX_PLAYERS, WIRE_VERSION } from '../constants.ts';

export const SlotSchema = z
  .number()
  .int()
  .min(0)
  .max(MAX_PLAYERS - 1);
export const FrameSchema = z.number().int().min(0).max(0x7fffffff);
export const AttemptIdSchema = z.number().int().min(0).max(0xffffffff);
export const Sha256HexSchema = z.string().regex(/^[a-f0-9]{64}$/);

export const N64InputTupleSchema = z.tuple([
  z.number().int().min(0).max(0xffff),
  z.number().int().min(-128).max(127),
  z.number().int().min(-128).max(127),
  z.number().int().min(-128).max(127),
  z.number().int().min(-128).max(127),
]);

export const ControlHelloSchema = z
  .object({
    type: z.literal('hello'),
    wireVersion: z.literal(WIRE_VERSION),
    attemptId: AttemptIdSchema,
    slot: SlotSchema,
    coreBuildId: Sha256HexSchema,
    romSha256: Sha256HexSchema,
    sessionSaveHash: Sha256HexSchema.nullable(),
    sfuOnlyPreferred: z.boolean(),
    capabilities: z.array(z.string().min(1)).max(32),
  })
  .strict();

export const ControlGapAskSchema = z
  .object({
    type: z.literal('gap-ask'),
    attemptId: AttemptIdSchema,
    targetSlot: SlotSchema,
    fromFrame: FrameSchema,
    toFrame: FrameSchema,
  })
  .strict();

export const ControlConfirmedHashSchema = z
  .object({
    type: z.literal('confirmed-hash'),
    attemptId: AttemptIdSchema,
    slot: SlotSchema,
    frame: FrameSchema,
    rdramHash: z.number().int().min(0).max(0xffffffff),
    cpuHash: z.number().int().min(0).max(0xffffffff),
    pageHashesB64: z.string().max(65536).optional(),
  })
  .strict();

export const ControlAdmissionHeaderSchema = z
  .object({
    type: z.literal('admission-header'),
    transferId: z.string().min(1).max(64),
    attemptId: AttemptIdSchema,
    coreBuildId: Sha256HexSchema,
    snapshotFrame: FrameSchema,
    admissionFrame: FrameSchema,
    delay: z.number().int().min(0).max(MAX_DELAY),
    totalBytes: z
      .number()
      .int()
      .min(1)
      .max(32 * 1024 * 1024),
    sha256: Sha256HexSchema,
    appliedTagFrames: z.array(z.tuple([FrameSchema, z.number().int()])).max(256),
    inputTail: z
      .array(
        z
          .object({
            slot: SlotSchema,
            frame: FrameSchema,
            input: N64InputTupleSchema,
          })
          .strict(),
      )
      .max(1024),
  })
  .strict();

export const ControlTransferChunkSchema = z
  .object({
    type: z.literal('transfer-chunk'),
    transferId: z.string().min(1).max(64),
    attemptId: AttemptIdSchema,
    recipient: SlotSchema,
    offset: z.number().int().min(0),
    sha256: Sha256HexSchema,
    dataB64: z
      .string()
      .min(1)
      .max(96 * 1024),
  })
  .strict();

export const ControlTransferCancelSchema = z
  .object({
    type: z.literal('transfer-cancel'),
    transferId: z.string().min(1).max(64),
    attemptId: AttemptIdSchema,
    reason: z.enum(['rom-changed', 'attempt-closed', 'recipient-departed', 'error']),
  })
  .strict();

export const ControlSealTailSchema = z
  .object({
    type: z.literal('seal-tail'),
    attemptId: AttemptIdSchema,
    departedSlot: SlotSchema,
    sealFrame: FrameSchema,
    inputs: z.array(z.tuple([FrameSchema, N64InputTupleSchema])).max(512),
  })
  .strict();

export const ControlTelemetrySnapshotSchema = z
  .object({
    type: z.literal('telemetry-snapshot'),
    attemptId: AttemptIdSchema,
    confirmedFrame: FrameSchema,
    romSha256: Sha256HexSchema,
    sceneCurr: z.number().int().min(0).max(255),
    fields: z.record(z.string(), z.number().int()),
  })
  .strict();

export const ControlManualResyncRequestSchema = z
  .object({
    type: z.literal('manual-resync-request'),
    attemptId: AttemptIdSchema,
    requesterSlot: SlotSchema,
    reason: z.literal('user-opt-in'),
  })
  .strict();

const R = { attemptId: AttemptIdSchema, resyncId: z.string().min(1).max(64) };
const RF = { ...R, targetFrame: FrameSchema };
const RB = { type: z.literal('resync-offer'), ...RF, hostSlot: SlotSchema, targetSlot: SlotSchema };
export const ControlResyncPauseSchema = z
  .object({ type: z.literal('resync-pause'), ...RF, hostSlot: SlotSchema, reason: z.enum(['manual', 'auto']) })
  .strict();
export const ControlResyncOfferSchema = z
  .object({
    ...RB,
    transferId: z.string().min(1).max(64),
    totalBytes: z.number().int().min(1).max(33_554_432),
    sha256: Sha256HexSchema,
  })
  .strict();
export const ControlResyncReadySchema = z
  .object({ type: z.literal('resync-ready'), ...R, slot: SlotSchema, ok: z.boolean() })
  .strict();
export const ControlResyncResumeSchema = z
  .object({
    type: z.literal('resync-resume'),
    ...RF,
    ok: z.boolean().optional(),
    resyncGen: z.number().int().min(0).max(3).optional(),
  })
  .strict();

export const RtcSignalPayloadSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('offer'), sdp: z.string().min(1).max(65_536) }).strict(),
  z.object({ kind: z.literal('answer'), sdp: z.string().min(1).max(65_536) }).strict(),
  z
    .object({
      kind: z.literal('ice'),
      candidate: z.string().min(1).max(8192),
      sdpMid: z.string().max(128).nullable(),
      sdpMLineIndex: z.number().int().min(0).max(64).nullable(),
    })
    .strict(),
]);

export type RtcSignalPayload = z.infer<typeof RtcSignalPayloadSchema>;

export const ControlRtcSignalSchema = z
  .object({
    type: z.literal('rtc-signal'),
    attemptId: AttemptIdSchema,
    epoch: z.number().int().min(0).max(0xffffffff),
    probeGeneration: z.number().int().min(1).max(0xffffffff),
    fromSlot: SlotSchema,
    targetSlot: SlotSchema,
    signal: RtcSignalPayloadSchema,
  })
  .strict();

export type ControlRtcSignal = z.infer<typeof ControlRtcSignalSchema>;

export const ControlRomOfferSchema = z
  .object({
    type: z.literal('rom-offer'),
    attemptId: AttemptIdSchema,
    sharingEnabled: z.boolean(),
    romSha256: Sha256HexSchema.nullable(),
    size: z
      .number()
      .int()
      .min(0)
      .max(128 * 1024 * 1024),
    name: z.string().max(128).optional(),
  })
  .strict();

export const ControlRomRequestSchema = z
  .object({
    type: z.literal('rom-request'),
    attemptId: AttemptIdSchema,
    transferId: z.string().min(1).max(64),
    romSha256: Sha256HexSchema,
    offset: z
      .number()
      .int()
      .min(0)
      .max(128 * 1024 * 1024),
  })
  .strict();

export const ControlNativePauseSchema = z
  .object({
    type: z.literal('native-pause'),
    attemptId: AttemptIdSchema,
    pause: z
      .object({
        owner: SlotSchema,
        mode: z.enum(['normal', '12cb']),
        requested: z.boolean(),
      })
      .strict()
      .nullable(),
  })
  .strict();

export const ControlMessageSchema = z.discriminatedUnion('type', [
  ControlHelloSchema,
  ControlGapAskSchema,
  ControlConfirmedHashSchema,
  ControlAdmissionHeaderSchema,
  ControlTransferChunkSchema,
  ControlTransferCancelSchema,
  ControlSealTailSchema,
  ControlTelemetrySnapshotSchema,
  ControlManualResyncRequestSchema,
  ControlResyncPauseSchema,
  ControlResyncOfferSchema,
  ControlResyncReadySchema,
  ControlResyncResumeSchema,
  ControlRtcSignalSchema,
  ControlRomOfferSchema,
  ControlRomRequestSchema,
  ControlNativePauseSchema,
]);

export type ControlMessage = z.infer<typeof ControlMessageSchema>;
