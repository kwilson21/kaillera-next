import { z } from '../zod-jitless.ts';
import { MAX_DELAY, MAX_PLAYERS, WIRE_VERSION } from '../constants.ts';

export const MAX_SPECTATORS = 16;
import {
  AttemptIdSchema,
  ControlRtcSignalSchema,
  FrameSchema,
  Sha256HexSchema,
  SlotSchema,
} from './control-schemas.ts';

export const GameModeSchema = z.enum(['rollback', 'lockstep', 'streaming']);
export type GameMode = z.infer<typeof GameModeSchema>;

export const SfuProviderSchema = z.enum(['cloudflare-realtime', 'livekit']);
export type SfuProvider = z.infer<typeof SfuProviderSchema>;

export const DeviceTypeSchema = z.enum(['desktop', 'mobile']);
export type DeviceType = z.infer<typeof DeviceTypeSchema>;

export const InputTypeSchema = z.enum(['keyboard', 'gamepad']);
export type InputType = z.infer<typeof InputTypeSchema>;

export const TrainingConsentStatusSchema = z.enum(['unknown', 'consented', 'declined', 'withdrawn']);
export type TrainingConsentStatus = z.infer<typeof TrainingConsentStatusSchema>;

export const SfuPeerSchema = z
  .object({
    slot: SlotSchema,
    sessionId: z.string().regex(/^[A-Za-z0-9_-]{4,128}$/),
  })
  .strict();

export type SfuPeer = z.infer<typeof SfuPeerSchema>;

export const RoomIdSchema = z.string().regex(/^[A-Za-z0-9]{3,16}$/);
export const PlayerIdSchema = z.string().min(1).max(64);
export const PlayerNameSchema = z.string().min(1).max(24);

export const SeatViewSchema = z
  .object({
    slot: SlotSchema,
    pid: PlayerIdSchema.nullable(),
    name: PlayerNameSchema.nullable(),
    seatGeneration: z.number().int().min(0),
    connected: z.boolean(),
    disconnectedAtMs: z.number().int().nullable(),
    sfuOnlyPreferred: z.boolean(),
    romReady: z.boolean(),
    sealedAtFrame: FrameSchema.nullable(),
    deviceType: DeviceTypeSchema.optional(),
    inputType: InputTypeSchema.optional(),
    trainingConsent: TrainingConsentStatusSchema.optional(),
  })
  .strict();

export type SeatView = z.infer<typeof SeatViewSchema>;

export const SpectatorViewSchema = z
  .object({
    pid: PlayerIdSchema,
    name: z.string().min(1).max(24).nullable(),
  })
  .strict();

export type SpectatorView = z.infer<typeof SpectatorViewSchema>;

export const RoomViewSchema = z
  .object({
    roomId: RoomIdSchema,
    roomVersion: z.number().int().min(0),
    engineVersion: z.enum(['v1', 'v2']),
    mode: GameModeSchema,
    listed: z.boolean(),
    hasPassword: z.boolean(),
    captureAllowed: z.boolean(),
    roomOwnerId: PlayerIdSchema.nullable(),
    matchHostSlot: SlotSchema.nullable(),
    attemptId: AttemptIdSchema,
    delay: z.number().int().min(0).max(MAX_DELAY),
    gameId: z.string().max(64).nullable(),
    romSha256: Sha256HexSchema.nullable(),
    romName: z.string().max(128).nullable().optional(),
    romSize: z.number().int().min(0).nullable().optional(),
    romSharing: z.boolean().optional(),
    sessionSaveHash: Sha256HexSchema.nullable(),
    seats: z.array(SeatViewSchema).length(MAX_PLAYERS),
    attemptSlots: z.array(SlotSchema).max(MAX_PLAYERS).optional(),
    sfuProvider: SfuProviderSchema.optional(),
    sfuPeers: z.array(SfuPeerSchema).max(MAX_PLAYERS).optional(),
    spectatorCount: z.number().int().min(0),
    spectators: z.array(SpectatorViewSchema).max(MAX_SPECTATORS).optional(),
    anyContributorWithdrawn: z.boolean().optional(),
    state: z.enum(['lobby', 'playing', 'closed']),
  })
  .strict();

export type RoomView = z.infer<typeof RoomViewSchema>;

/** Preserves exact v1 `GET /list` bare-array contract (`server/src/api/app.py:1216-1268`, ADR D10). */
export const LobbyListItemSchema = z
  .object({
    room_name: z.string().max(64),
    room_code: RoomIdSchema.optional(),
    game_id: z.string().max(64).nullable(),
    game: z.string().max(64).optional(),
    host_name: z.string().max(32),
    player_count: z.number().int().min(0).max(MAX_PLAYERS),
    max_players: z.number().int().min(1).max(MAX_PLAYERS),
    spectator_count: z.number().int().min(0).optional(),
    max_spectators: z.number().int().min(0).optional(),
    status: z.enum(['lobby', 'playing']),
    has_password: z.boolean(),
    listed: z.boolean().optional(),
    started_at: z.number().nullable().optional(),
    frame_url: z.string().nullable().optional(),
    frame_age_s: z.number().nullable().optional(),
  })
  .strict();

export const LobbyListResponseSchema = z.array(LobbyListItemSchema);

export const ClientWsMessageSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('join'),
      wireVersion: z.literal(WIRE_VERSION),
      pid: PlayerIdSchema,
      name: PlayerNameSchema,
      role: z.enum(['player', 'spectator']),
      sfuOnlyPreferred: z.boolean(),
      reconnectToken: z.string().min(1).max(512).optional(),
      spectatorToken: z.string().min(1).max(512).optional(),
      password: z.string().max(128).optional(),
      capabilities: z.array(z.string().min(1)).max(32),
      deviceType: DeviceTypeSchema.optional(),
      inputType: InputTypeSchema.optional(),
      trainingConsent: TrainingConsentStatusSchema.optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('claim-slot'),
      slot: SlotSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal('release-slot'),
    })
    .strict(),
  z
    .object({
      type: z.literal('rom-ready'),
      ready: z.boolean(),
      sha256: Sha256HexSchema.nullable().optional(),
      name: z.string().max(128).nullable().optional(),
      size: z.number().int().min(0).nullable().optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('set-name'),
      name: PlayerNameSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal('set-input-type'),
      inputType: InputTypeSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal('set-training-consent'),
      consent: TrainingConsentStatusSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal('update-room-settings'),
      listed: z.boolean().optional(),
      captureAllowed: z.boolean().optional(),
      mode: GameModeSchema.optional(),
      romSharing: z.boolean().optional(),
      password: z.string().max(128).nullable().optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('start-attempt'),
      mode: GameModeSchema,
      delay: z.number().int().min(0).max(MAX_DELAY),
      romSha256: Sha256HexSchema,
      sessionSaveHash: Sha256HexSchema.nullable(),
    })
    .strict(),
  z
    .object({
      type: z.literal('end-attempt'),
      attemptId: AttemptIdSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal('seal-report'),
      attemptId: AttemptIdSchema,
      departedSlot: SlotSchema,
      highestContiguousFrame: z.number().int().min(-1).max(0x7fffffff),
    })
    .strict(),
  z
    .object({
      type: z.literal('match-result'),
      attemptId: AttemptIdSchema,
      winnerSlot: SlotSchema.nullable(),
      finalFrame: FrameSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal('leave'),
    })
    .strict(),
  z
    .object({
      type: z.literal('kick'),
      targetPid: PlayerIdSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal('ban'),
      targetPid: PlayerIdSchema,
    })
    .strict(),
  ControlRtcSignalSchema,
]);

export type ClientWsMessage = z.infer<typeof ClientWsMessageSchema>;
