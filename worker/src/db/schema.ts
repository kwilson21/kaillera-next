import { sql } from 'drizzle-orm';
import { check, index, integer, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core';

/**
 * Portable Drizzle D1 / OpenOrange SQLite schema matching `worker/migrations/0001_v2_expand.sql`
 * (ADR v3.1 D4, D13, D15, D16).
 * Strictly portable SQLite subset: zero SQL math functions, zero DELETE/UPDATE ... LIMIT.
 */

export const coreBuilds = sqliteTable('core_builds', {
  coreBuildId: text('core_build_id').primaryKey(),
  mupenSha: text('mupen_sha').notNull(),
  abiVersion: integer('abi_version').notNull(),
  r2KeyWebgl2: text('r2_key_webgl2').notNull(),
  r2KeyNullVideo: text('r2_key_null_video').notNull(),
  createdAt: text('created_at')
    .notNull()
    .default(sql`(datetime('now'))`),
  retainUntil: text('retain_until').notNull(),
});

export type CoreBuildRow = typeof coreBuilds.$inferSelect;
export type NewCoreBuildRow = typeof coreBuilds.$inferInsert;

export const krecArtifacts = sqliteTable(
  'krec_artifacts',
  {
    artifactId: text('artifact_id').primaryKey(),
    matchId: text('match_id').notNull(),
    attemptId: integer('attempt_id').notNull(),
    lifecycle: text('lifecycle', { enum: ['diagnostics', 'training', 'shared'] }).notNull(),
    objectKey: text('object_key').notNull().unique(),
    sessionSaveKey: text('session_save_key'),
    coreBuildId: text('core_build_id').notNull(),
    romSha256: text('rom_sha256').notNull(),
    sizeBytes: integer('size_bytes').notNull(),
    coldBoot: integer('cold_boot').notNull(),
    allPlayersConsented: integer('all_players_consented').notNull(),
    createdAt: text('created_at')
      .notNull()
      .default(sql`(datetime('now'))`),
    expiresAt: text('expires_at').notNull(),
  },
  (t) => [
    index('idx_krec_artifacts_match').on(t.matchId, t.attemptId),
    index('idx_krec_artifacts_lifecycle_expiry').on(t.lifecycle, t.expiresAt),
    check('chk_krec_lifecycle', sql`${t.lifecycle} IN ('diagnostics', 'training', 'shared')`),
    check('chk_krec_size_positive', sql`${t.sizeBytes} > 0`),
    check('chk_krec_cold_boot_bool', sql`${t.coldBoot} IN (0, 1)`),
    check('chk_krec_consent_bool', sql`${t.allPlayersConsented} IN (0, 1)`),
  ],
);

export type KrecArtifactRow = typeof krecArtifacts.$inferSelect;
export type NewKrecArtifactRow = typeof krecArtifacts.$inferInsert;

export const r2DeleteQueue = sqliteTable(
  'r2_delete_queue',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    objectKey: text('object_key').notNull().unique(),
    matchId: text('match_id').notNull(),
    lastError: text('last_error'),
    attempts: integer('attempts').notNull().default(1),
    createdAt: text('created_at')
      .notNull()
      .default(sql`(datetime('now'))`),
    nextRetryAt: text('next_retry_at')
      .notNull()
      .default(sql`(datetime('now'))`),
  },
  (t) => [index('idx_r2_delete_queue_retry').on(t.nextRetryAt)],
);

export type R2DeleteQueueRow = typeof r2DeleteQueue.$inferSelect;
export type NewR2DeleteQueueRow = typeof r2DeleteQueue.$inferInsert;

export const ogPreviews = sqliteTable(
  'og_previews',
  {
    roomId: text('room_id').primaryKey(),
    objectKey: text('object_key').notNull(),
    listed: integer('listed').notNull(),
    hasPassword: integer('has_password').notNull(),
    captureAllowed: integer('capture_allowed').notNull(),
    updatedAt: text('updated_at')
      .notNull()
      .default(sql`(datetime('now'))`),
  },
  (t) => [
    check('chk_og_listed_bool', sql`${t.listed} IN (0, 1)`),
    check('chk_og_has_password_bool', sql`${t.hasPassword} IN (0, 1)`),
    check('chk_og_capture_allowed_bool', sql`${t.captureAllowed} IN (0, 1)`),
  ],
);

export type OgPreviewRow = typeof ogPreviews.$inferSelect;
export type NewOgPreviewRow = typeof ogPreviews.$inferInsert;

export const v2Feedback = sqliteTable(
  'v2_feedback',
  {
    id: text('id').primaryKey(),
    category: text('category', { enum: ['bug', 'feature', 'general'] }).notNull(),
    message: text('message').notNull(),
    email: text('email'),
    page: text('page'),
    contextJson: text('context_json'),
    roomCode: text('room_code'),
    matchId: text('match_id'),
    userAgent: text('user_agent'),
    ipHash: text('ip_hash').notNull(),
    receivedAtMs: integer('received_at_ms').notNull(),
    createdAt: text('created_at')
      .notNull()
      .default(sql`(datetime('now'))`),
  },
  (t) => [
    index('idx_v2_feedback_received_at').on(t.receivedAtMs),
    index('idx_v2_feedback_category_received_at').on(t.category, t.receivedAtMs),
    check('chk_v2_feedback_category', sql`${t.category} IN ('bug', 'feature', 'general')`),
  ],
);

export type V2FeedbackRow = typeof v2Feedback.$inferSelect;
export type NewV2FeedbackRow = typeof v2Feedback.$inferInsert;

export const v2StatsMeta = sqliteTable('v2_stats_meta', {
  key: text('key').primaryKey(),
  valueMs: integer('value_ms').notNull(),
  updatedAt: text('updated_at')
    .notNull()
    .default(sql`(datetime('now'))`),
});

export type V2StatsMetaRow = typeof v2StatsMeta.$inferSelect;
export type NewV2StatsMetaRow = typeof v2StatsMeta.$inferInsert;

export const trainingConsent = sqliteTable(
  'training_consent',
  {
    receiptHash: text('receipt_hash').primaryKey(),
    contributorId: text('contributor_id').notNull().unique(),
    revision: integer('revision').notNull(),
    noticeVersion: integer('notice_version'),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [
    check('chk_training_consent_revision_positive', sql`${t.revision} > 0`),
    check('chk_training_consent_notice_positive', sql`${t.noticeVersion} > 0`),
  ],
);

export type TrainingConsentRow = typeof trainingConsent.$inferSelect;
export type NewTrainingConsentRow = typeof trainingConsent.$inferInsert;

export const trainingRateLimits = sqliteTable(
  'training_rate_limits',
  {
    ipHash: text('ip_hash').primaryKey(),
    windowId: integer('window_id').notNull(),
    hitCount: integer('hit_count').notNull(),
  },
  (t) => [
    index('idx_training_rate_limits_window').on(t.windowId),
    check('chk_training_rate_limits_hit_positive', sql`${t.hitCount} > 0`),
  ],
);

export type TrainingRateLimitRow = typeof trainingRateLimits.$inferSelect;
export type NewTrainingRateLimitRow = typeof trainingRateLimits.$inferInsert;

export const ogPreviewRateLimits = sqliteTable(
  'og_preview_rate_limits',
  {
    bucketKey: text('bucket_key').primaryKey(),
    windowId: integer('window_id').notNull(),
    hitCount: integer('hit_count').notNull(),
  },
  (t) => [
    index('idx_og_preview_rate_limits_window').on(t.windowId),
    check('chk_og_preview_rate_limits_hit_positive', sql`${t.hitCount} > 0`),
  ],
);

export type OgPreviewRateLimitRow = typeof ogPreviewRateLimits.$inferSelect;
export type NewOgPreviewRateLimitRow = typeof ogPreviewRateLimits.$inferInsert;

export const krecArtifactSubjects = sqliteTable(
  'krec_artifact_subjects',
  {
    artifactId: text('artifact_id').notNull(),
    contributorId: text('contributor_id').notNull(),
    createdAt: text('created_at')
      .notNull()
      .default(sql`(datetime('now'))`),
  },
  (t) => [
    primaryKey({ columns: [t.artifactId, t.contributorId] }),
    index('idx_krec_subjects_contributor').on(t.contributorId),
  ],
);

export type KrecArtifactSubjectRow = typeof krecArtifactSubjects.$inferSelect;
export type NewKrecArtifactSubjectRow = typeof krecArtifactSubjects.$inferInsert;

export const v2Schema = {
  coreBuilds,
  krecArtifacts,
  r2DeleteQueue,
  ogPreviews,
  v2Feedback,
  v2StatsMeta,
  trainingConsent,
  trainingRateLimits,
  ogPreviewRateLimits,
  krecArtifactSubjects,
} as const;
