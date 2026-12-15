import type { GameMode } from '../../shared/protocol/room-schemas.ts';

export const MAX_LOG_QUEUE = 1000;
export const MAX_EVENT_QUEUE = 200;
export const MAX_DESYNC_QUEUE = 64;
export const MAX_CLIENT_EVENTS_PER_BATCH = 50;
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

interface QueuedLog {
  readonly kind: 'log' | 'clog' | 'audit';
  readonly seq: number;
  readonly entry: ObsJsonValue;
}

interface LogChunkPayload {
  kind: 'log' | 'clog' | 'audit';
  firstSeq: number;
  lastSeq: number;
  entries: ObsJsonValue[];
}

interface SessionLogsPayload {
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

interface ClientEventsPayload {
  roomId: string;
  events: ClientEventInput[];
  userAgent?: string;
}

type MatchMetricsPayload = MatchMetricsInput & { readonly roomId: string };
type DesyncEventPayload = DesyncEventInput & { readonly roomId: string };
type ObsPayload = SessionLogsPayload | ClientEventsPayload | MatchMetricsPayload | DesyncEventPayload;

interface TimeoutSignalHandle {
  readonly signal: AbortSignal | undefined;
  readonly cleanup: () => void;
}

interface PagehideDispatchResult {
  readonly ok: boolean;
  readonly bytes: number;
  readonly beaconed: number;
}

function makeTimeoutSignal(timeoutMs: number): TimeoutSignalHandle {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function')
    return { signal: AbortSignal.timeout(timeoutMs), cleanup: () => {} };
  return { signal: undefined, cleanup: () => {} };
}

const defaultSendBeacon = (): ((url: string, data: Blob) => boolean) | undefined =>
  typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function'
    ? navigator.sendBeacon.bind(navigator)
    : undefined;

/**
 * Pure-ESM client observability batcher (`session-logs`, `desync-events`, `client-events`,
 * `match-metrics`, `screenshots`):
 * - Bounded queues (`MAX_LOG_QUEUE = 1000`, `MAX_EVENT_QUEUE = 200`)
 * - 5 s periodic flush with `AbortSignal.timeout(8_000)`
 * - Immediate flush on desync, match-end, and `pagehide`
 * - `fetch(..., { keepalive: true })` primary + `sendBeacon(url, Blob)` fallback (never query-string token)
 * - Aggregate `<= 60 KiB` (`61_440` B) `pagehide` budget prioritized metrics -> desync -> client -> logs
 */
export function createObservabilityBatcher(opts: ObservabilityBatcherOptions): ObservabilityBatcherHandle {
  const encoder = new TextEncoder();
  const timeoutMs = Math.max(1, opts.timeoutMs ?? OBSERVABILITY_FETCH_TIMEOUT_MS);
  const budgetCap = Math.max(256, opts.pagehideBudgetBytes ?? PAGEHIDE_BEACON_BUDGET_BYTES);
  const sendBeacon = opts.sendBeacon ?? defaultSendBeacon();
  const makeEpoch = () =>
    opts.randomId ? opts.randomId() : (globalThis.crypto?.randomUUID?.() ?? `ep-${Date.now()}`).slice(0, 64);

  const logEpoch = makeEpoch();
  const auditEpoch = makeEpoch();
  let nextLogSeq = 0;
  let nextAuditSeq = 0;
  let disposed = false;
  let flushInFlight: Promise<FlushReport> | null = null;

  let sessionCtx: SessionLogContext | null = null;
  let pendingMetrics: MatchMetricsInput | null = null;
  const logQueue: QueuedLog[] = [];
  const eventQueue: ClientEventInput[] = [];
  const desyncQueue: DesyncEventInput[] = [];

  const normUserAgent = opts.userAgent ? opts.userAgent.slice(0, 256) : undefined;
  const cleanEndedBy = (v: string | undefined): string | undefined => {
    const trimmed = v?.trim();
    return trimmed ? trimmed.slice(0, 32) : undefined;
  };
  const removeSent = <T>(queue: T[], sent: readonly T[]): void => {
    const sentSet = new Set(sent);
    const keep = queue.filter((item) => !sentSet.has(item));
    queue.length = 0;
    queue.push(...keep);
  };
  const byteLen = (s: string): number => encoder.encode(s).byteLength;

  const postWithAuth = async (url: string, token: string, payload: ObsPayload): Promise<boolean> => {
    const { signal, cleanup } = makeTimeoutSignal(timeoutMs);
    try {
      const init: RequestInit = {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify(payload),
        keepalive: true,
      };
      if (signal) init.signal = signal;
      const res = await opts.fetchImpl(url, init);
      return res.ok;
    } catch {
      return false;
    } finally {
      cleanup();
    }
  };

  const buildLogPayload = (items: readonly QueuedLog[], endedBy?: string): SessionLogsPayload | null => {
    if (!sessionCtx) return null;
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
    const payload: SessionLogsPayload = {
      roomId: opts.roomId,
      matchId: sessionCtx.matchId,
      attemptId: sessionCtx.attemptId,
      logEpoch,
      auditEpoch,
    };
    if (sessionCtx.slot !== undefined) payload.slot = sessionCtx.slot;
    if (sessionCtx.playerName !== undefined) payload.playerName = sessionCtx.playerName;
    if (sessionCtx.mode !== undefined) payload.mode = sessionCtx.mode;
    const resolvedEnd = cleanEndedBy(endedBy) ?? cleanEndedBy(sessionCtx.endedBy);
    if (resolvedEnd) payload.endedBy = resolvedEnd;
    if (sessionCtx.summary !== undefined) payload.summary = sessionCtx.summary;
    if (sessionCtx.context !== undefined) payload.context = sessionCtx.context;
    if (chunks.length > 0) payload.chunks = chunks.slice(-32);
    return payload;
  };

  const runFlush = async (endedBy?: string): Promise<FlushReport> => {
    if (disposed) return { sent: 0, bytesUsed: 0, usedBeacon: 0 };
    const token = opts.getReconnectToken();
    if (!token) return { sent: 0, bytesUsed: 0, usedBeacon: 0 };
    let sent = 0;
    let bytesUsed = 0;

    if (pendingMetrics) {
      const { endedBy: mEnd, ...mRest } = pendingMetrics;
      const endTag = cleanEndedBy(mEnd) ?? cleanEndedBy(endedBy);
      const body: MatchMetricsPayload = endTag
        ? { roomId: opts.roomId, ...mRest, endedBy: endTag }
        : { roomId: opts.roomId, ...mRest };
      if (await postWithAuth('/api/v2/observability/match-metrics', token, body)) {
        if (pendingMetrics && pendingMetrics.matchId === mRest.matchId && pendingMetrics.attemptId === mRest.attemptId)
          pendingMetrics = null;
        sent += 1;
        bytesUsed += byteLen(JSON.stringify(body));
      }
    }
    while (desyncQueue.length > 0 && !disposed) {
      const item = desyncQueue[0]!;
      const body: DesyncEventPayload = { roomId: opts.roomId, ...item };
      if (!(await postWithAuth('/api/v2/observability/desync-events', token, body))) break;
      removeSent(desyncQueue, [item]);
      sent += 1;
      bytesUsed += byteLen(JSON.stringify(body));
    }
    while (eventQueue.length > 0 && !disposed) {
      const batch = eventQueue.slice(0, MAX_CLIENT_EVENTS_PER_BATCH);
      const body: ClientEventsPayload = { roomId: opts.roomId, events: batch };
      if (normUserAgent) body.userAgent = normUserAgent;
      if (!(await postWithAuth('/api/v2/observability/client-events', token, body))) break;
      removeSent(eventQueue, batch);
      sent += 1;
      bytesUsed += byteLen(JSON.stringify(body));
    }
    if ((logQueue.length > 0 || cleanEndedBy(endedBy)) && sessionCtx && !disposed) {
      const taken = logQueue.slice(0, logQueue.length);
      const body = buildLogPayload(taken, endedBy);
      if (body && (await postWithAuth('/api/v2/observability/session-logs', token, body))) {
        removeSent(logQueue, taken);
        sent += 1;
        bytesUsed += byteLen(JSON.stringify(body));
      }
    }
    return { sent, bytesUsed, usedBeacon: 0 };
  };

  const flush = (flushOpts?: { readonly endedBy?: string | undefined }): Promise<FlushReport> => {
    if (disposed) return Promise.resolve({ sent: 0, bytesUsed: 0, usedBeacon: 0 });
    if (flushInFlight) return flushInFlight;
    const p = runFlush(flushOpts?.endedBy).finally(() => {
      if (flushInFlight === p) flushInFlight = null;
    });
    flushInFlight = p;
    return p;
  };

  const dispatchPagehideItem = (
    url: string,
    token: string,
    payload: ObsPayload,
    remaining: number,
  ): PagehideDispatchResult => {
    const fetchJson = JSON.stringify(payload);
    const beaconJson = JSON.stringify({ ...payload, reconnectToken: token });
    const beaconBytes = byteLen(beaconJson);
    if (beaconBytes > remaining) return { ok: false, bytes: 0, beaconed: 0 };

    const tryBeacon = (): boolean => {
      if (!sendBeacon || typeof Blob !== 'function') return false;
      try {
        return sendBeacon(url, new Blob([beaconJson], { type: 'application/json' }));
      } catch {
        return false;
      }
    };

    try {
      const p = opts.fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: fetchJson,
        keepalive: true,
      });
      void p.then(
        (res) => {
          if (!res.ok && res.status >= 500) tryBeacon();
        },
        () => {
          tryBeacon();
        },
      );
      return { ok: true, bytes: beaconBytes, beaconed: 0 };
    } catch {
      const sentB = tryBeacon();
      return { ok: sentB, bytes: sentB ? beaconBytes : 0, beaconed: sentB ? 1 : 0 };
    }
  };

  const flushOnPageHide = (): FlushReport => {
    if (disposed) return { sent: 0, bytesUsed: 0, usedBeacon: 0 };
    const token = opts.getReconnectToken();
    if (!token) return { sent: 0, bytesUsed: 0, usedBeacon: 0 };
    let [remaining, sent, usedBeacon] = [budgetCap, 0, 0];
    const take = (url: string, body: ObsPayload): boolean => {
      const r = dispatchPagehideItem(url, token, body, remaining);
      if (!r.ok) return false;
      remaining -= r.bytes;
      sent += 1;
      usedBeacon += r.beaconed;
      return true;
    };

    if (pendingMetrics) {
      const { endedBy: mEnd, ...mRest } = pendingMetrics;
      const metricsBody: MatchMetricsPayload = {
        roomId: opts.roomId,
        ...mRest,
        endedBy: cleanEndedBy(mEnd) ?? 'pagehide',
      };
      if (take('/api/v2/observability/match-metrics', metricsBody)) pendingMetrics = null;
    }
    while (desyncQueue.length > 0) {
      const item = desyncQueue[0]!;
      if (!take('/api/v2/observability/desync-events', { roomId: opts.roomId, ...item })) break;
      removeSent(desyncQueue, [item]);
    }
    if (eventQueue.length > 0 && remaining > 128) {
      for (let batch = eventQueue.slice(-MAX_CLIENT_EVENTS_PER_BATCH); batch.length > 0;) {
        const body: ClientEventsPayload = { roomId: opts.roomId, events: batch };
        if (normUserAgent) body.userAgent = normUserAgent;
        if (take('/api/v2/observability/client-events', body)) {
          removeSent(eventQueue, batch);
          break;
        }
        if (batch.length === 1) break;
        batch = batch.slice(Math.ceil(batch.length / 2));
      }
    }
    if (logQueue.length > 0 && sessionCtx && remaining > 256) {
      for (let slice = logQueue.slice(-100); slice.length > 0;) {
        const body = buildLogPayload(slice, 'pagehide');
        if (body && take('/api/v2/observability/session-logs', body)) {
          removeSent(logQueue, slice);
          break;
        }
        if (slice.length === 1) break;
        slice = slice.slice(Math.ceil(slice.length / 2));
      }
    }
    return { sent, bytesUsed: budgetCap - remaining, usedBeacon };
  };

  const intervalMs = opts.flushIntervalMs ?? OBSERVABILITY_FLUSH_INTERVAL_MS;
  const timer =
    intervalMs > 0
      ? globalThis.setInterval(() => {
          if (pendingMetrics || desyncQueue.length > 0 || eventQueue.length > 0 || logQueue.length > 0) void flush();
        }, intervalMs)
      : null;
  if (timer && typeof timer === 'object' && 'unref' in timer) timer.unref?.();

  return {
    setSessionContext(ctx) {
      if (disposed) return;
      if (sessionCtx && sessionCtx.matchId !== ctx.matchId) [nextLogSeq, nextAuditSeq] = [0, 0];
      sessionCtx = ctx;
    },
    enqueueLog(entry, kind = 'log') {
      if (disposed) return;
      const seq = kind === 'audit' ? nextAuditSeq++ : nextLogSeq++;
      if (logQueue.length >= MAX_LOG_QUEUE) logQueue.shift();
      logQueue.push({ kind, seq, entry });
    },
    enqueueClientEvent(ev) {
      if (disposed) return;
      if (eventQueue.length >= MAX_EVENT_QUEUE) eventQueue.shift();
      eventQueue.push({ ...ev, createdAt: ev.createdAt ?? (opts.nowIso ? opts.nowIso() : new Date().toISOString()) });
    },
    recordDesyncEvent(ev) {
      if (disposed) return Promise.resolve({ sent: 0, bytesUsed: 0, usedBeacon: 0 });
      if (desyncQueue.length >= MAX_DESYNC_QUEUE) desyncQueue.shift();
      desyncQueue.push(ev);
      return flush();
    },
    updateMatchMetrics(metrics) {
      if (!disposed) pendingMetrics = metrics;
    },
    async uploadScreenshot(shot) {
      const token = disposed || shot.jpegBytes.byteLength === 0 ? null : opts.getReconnectToken();
      if (!token) return false;
      const q = new URLSearchParams({
        roomId: opts.roomId,
        matchId: shot.matchId,
        attemptId: String(shot.attemptId),
        frame: String(shot.frame),
        reason: shot.reason,
      });
      if (shot.slot !== undefined && shot.slot >= 0 && shot.slot <= 3) q.set('slot', String(shot.slot));
      const { signal, cleanup } = makeTimeoutSignal(timeoutMs);
      try {
        const body = new Uint8Array(new ArrayBuffer(shot.jpegBytes.byteLength));
        body.set(shot.jpegBytes);
        const init: RequestInit = {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'image/jpeg' },
          body,
        };
        if (signal) init.signal = signal;
        return (await opts.fetchImpl(`/api/v2/observability/screenshots?${q.toString()}`, init)).ok;
      } catch {
        return false;
      } finally {
        cleanup();
      }
    },
    flush,
    flushOnPageHide,
    getQueueSizes: () => ({
      logs: logQueue.length,
      events: eventQueue.length,
      desyncs: desyncQueue.length,
      hasPendingMetrics: pendingMetrics !== null,
    }),
    dispose() {
      if (disposed) return;
      disposed = true;
      if (timer !== null) globalThis.clearInterval(timer);
      [logQueue.length, eventQueue.length, desyncQueue.length, pendingMetrics] = [0, 0, 0, null];
    },
  };
}
