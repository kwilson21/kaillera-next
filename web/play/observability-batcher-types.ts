import type { GameMode } from '../../shared/protocol/room-schemas.ts';

export const MAX_LOG_QUEUE = 1000;
export const MAX_EVENT_QUEUE = 200;
export const MAX_DESYNC_QUEUE = 64;
export const MAX_CLIENT_EVENTS_PER_BATCH = 50;
export const MAX_LOG_HTTP_BATCH_BYTES = 256 * 1024;
export const OBSERVABILITY_FLUSH_INTERVAL_MS = 5_000;
export const OBSERVABILITY_FETCH_TIMEOUT_MS = 8_000;
export const PAGEHIDE_BEACON_BUDGET_BYTES = 61_440;

export type ObsJsonValue = string | number | boolean | null | ObsJsonValue[] | { [key: string]: ObsJsonValue };

export interface ClientEventInput {
  readonly type: string;
  readonly message?: string | null | undefined;
  readonly meta?: Record<string, ObsJsonValue> | null | undefined;
  readonly matchId?: string | undefined;
  readonly slot?: number | undefined;
  readonly createdAt?: string | undefined;
}

export interface DesyncEventInput {
  readonly matchId: string;
  readonly attemptId: number;
  readonly slot?: number | undefined;
  readonly frame: number;
  readonly field: string;
  readonly trigger: string;
  readonly hashes?: ObsJsonValue | undefined;
  readonly replayMeta?: ObsJsonValue | undefined;
}

export interface MatchMetricsInput {
  readonly matchId: string;
  readonly attemptId: number;
  readonly slot?: number | undefined;
  readonly mode?: GameMode | undefined;
  readonly peerCount?: number | undefined;
  readonly frames?: number | undefined;
  readonly durationSec?: number | undefined;
  readonly endedBy?: string | undefined;
  readonly mismatchCount?: number | undefined;
  readonly firstDivergenceFrame?: number | null | undefined;
  readonly lastCleanFrame?: number | null | undefined;
  readonly rollbacks?: number | undefined;
  readonly predictions?: number | undefined;
  readonly correctPredictions?: number | undefined;
  readonly maxRollbackDepth?: number | undefined;
  readonly failedRollbacks?: number | undefined;
  readonly toleranceHits?: number | undefined;
  readonly pacingThrottleCount?: number | undefined;
  readonly gameplayDiagnosis?: string | null | undefined;
}

export interface SessionLogContext {
  readonly matchId: string;
  readonly attemptId: number;
  readonly slot?: number | undefined;
  readonly playerName?: string | undefined;
  readonly mode?: GameMode | undefined;
  readonly endedBy?: string | undefined;
  readonly summary?: Record<string, ObsJsonValue> | undefined;
  readonly context?: Record<string, ObsJsonValue> | null | undefined;
}

export interface ObservabilityBatcherOptions {
  readonly roomId: string;
  readonly fetchImpl: typeof fetch;
  readonly apiOrigin?: string | undefined;
  readonly getReconnectToken: () => string | null;
  readonly sendBeacon?: ((url: string, data: Blob) => boolean) | undefined;
  readonly flushIntervalMs?: number | undefined;
  readonly timeoutMs?: number | undefined;
  readonly pagehideBudgetBytes?: number | undefined;
  readonly nowMs?: (() => number) | undefined;
  readonly nowIso?: (() => string) | undefined;
  readonly randomId?: (() => string) | undefined;
  readonly userAgent?: string | undefined;
}

export interface FlushReport {
  readonly sent: number;
  readonly bytesUsed: number;
  readonly usedBeacon: number;
}

export interface ObservabilityQueueSizes {
  readonly logs: number;
  readonly events: number;
  readonly desyncs: number;
  readonly hasPendingMetrics: boolean;
}

export interface ScreenshotUploadInput {
  readonly matchId: string;
  readonly attemptId: number;
  readonly frame: number;
  readonly reason: 'desync' | 'freeze';
  readonly jpegBytes: Uint8Array;
  readonly slot?: number | undefined;
}

export interface ObservabilityBatcherHandle {
  setSessionContext(ctx: SessionLogContext): void;
  enqueueLog(entry: ObsJsonValue, kind?: 'log' | 'clog' | 'audit'): void;
  enqueueClientEvent(ev: ClientEventInput): void;
  recordDesyncEvent(ev: DesyncEventInput): Promise<FlushReport>;
  updateMatchMetrics(metrics: MatchMetricsInput): void;
  uploadScreenshot(shot: ScreenshotUploadInput): Promise<boolean>;
  flush(opts?: { readonly endedBy?: string | undefined }): Promise<FlushReport>;
  flushOnPageHide(): FlushReport;
  getQueueSizes(): ObservabilityQueueSizes;
  dispose(): void;
}

export interface QueuedLog {
  readonly kind: 'log' | 'clog' | 'audit';
  readonly seq: number;
  readonly entry: ObsJsonValue;
  readonly ctx: SessionLogContext | null;
  readonly logEpoch: string;
  readonly auditEpoch: string;
}

export interface LogChunkPayload {
  kind: 'log' | 'clog' | 'audit';
  firstSeq: number;
  lastSeq: number;
  entries: ObsJsonValue[];
}

export interface SessionLogsPayload {
  roomId: string;
  matchId: string;
  attemptId: number;
  logEpoch: string;
  auditEpoch: string;
  slot?: number;
  playerName?: string;
  mode?: GameMode;
  endedBy?: string;
  summary?: Record<string, ObsJsonValue>;
  context?: Record<string, ObsJsonValue> | null;
  chunks?: LogChunkPayload[];
}

export interface ClientEventsPayload {
  roomId: string;
  events: ClientEventInput[];
  userAgent?: string;
}

export type MatchMetricsPayload = MatchMetricsInput & { readonly roomId: string };
export type DesyncEventPayload = DesyncEventInput & { readonly roomId: string };
export type ObsPayload = SessionLogsPayload | ClientEventsPayload | MatchMetricsPayload | DesyncEventPayload;

export interface TimeoutSignalHandle {
  readonly signal: AbortSignal | undefined;
  readonly cleanup: () => void;
}

export interface PagehideDispatchResult {
  readonly ok: boolean;
  readonly bytes: number;
  readonly beaconed: number;
}

export const cleanEndedBy = (v: string | undefined): string | undefined => {
  const trimmed = v?.trim();
  return trimmed ? trimmed.slice(0, 32) : undefined;
};

export function makeTimeoutSignal(timeoutMs: number): TimeoutSignalHandle {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function')
    return { signal: AbortSignal.timeout(timeoutMs), cleanup: () => {} };
  return { signal: undefined, cleanup: () => {} };
}

export const defaultSendBeacon = (): ((url: string, data: Blob) => boolean) | undefined =>
  typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function'
    ? navigator.sendBeacon.bind(navigator)
    : undefined;

export function groupLogChunks(items: readonly QueuedLog[]): LogChunkPayload[] {
  const chunks: LogChunkPayload[] = [];
  for (const item of items) {
    const last = chunks[chunks.length - 1];
    if (last && last.kind === item.kind && item.seq === last.lastSeq + 1 && last.entries.length < 1000) {
      last.entries.push(item.entry);
      last.lastSeq = item.seq;
    } else {
      chunks.push({ kind: item.kind, firstSeq: item.seq, lastSeq: item.seq, entries: [item.entry] });
    }
  }
  return chunks;
}

export function buildSessionLogsPayload(
  roomId: string,
  ctx: SessionLogContext,
  logEpoch: string,
  auditEpoch: string,
  items: readonly QueuedLog[],
  endedBy?: string,
): SessionLogsPayload {
  const chunks = groupLogChunks(items);
  const payload: SessionLogsPayload = {
    roomId,
    matchId: ctx.matchId,
    attemptId: ctx.attemptId,
    logEpoch,
    auditEpoch,
  };
  if (ctx.slot !== undefined) payload.slot = ctx.slot;
  if (ctx.playerName !== undefined) payload.playerName = ctx.playerName;
  if (ctx.mode !== undefined) payload.mode = ctx.mode;
  const resolvedEnd = cleanEndedBy(endedBy) ?? cleanEndedBy(ctx.endedBy);
  if (resolvedEnd) payload.endedBy = resolvedEnd;
  if (ctx.summary !== undefined) payload.summary = ctx.summary;
  if (ctx.context !== undefined) payload.context = ctx.context;
  if (chunks.length > 0) payload.chunks = chunks;
  return payload;
}
