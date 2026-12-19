import { resolveApiUrl } from '../site/runtime-config.ts';
import {
  buildSessionLogsPayload,
  cleanEndedBy,
  defaultSendBeacon,
  groupLogChunks,
  makeTimeoutSignal,
  MAX_CLIENT_EVENTS_PER_BATCH,
  MAX_DESYNC_QUEUE,
  MAX_EVENT_QUEUE,
  MAX_LOG_HTTP_BATCH_BYTES,
  MAX_LOG_QUEUE,
  OBSERVABILITY_FETCH_TIMEOUT_MS,
  OBSERVABILITY_FLUSH_INTERVAL_MS,
  PAGEHIDE_BEACON_BUDGET_BYTES,
  type ClientEventInput,
  type ClientEventsPayload,
  type DesyncEventInput,
  type DesyncEventPayload,
  type FlushReport,
  type MatchMetricsInput,
  type MatchMetricsPayload,
  type ObservabilityBatcherHandle,
  type ObservabilityBatcherOptions,
  type ObsPayload,
  type PagehideDispatchResult,
  type QueuedLog,
  type SessionLogContext,
} from './observability-batcher-types.ts';

export * from './observability-batcher-types.ts';

const MAX_NORMAL_KEEPALIVE_BYTES = 16 * 1024;

/**
 * Pure-ESM client observability batcher (`session-logs`, `desync-events`, `client-events`,
 * `match-metrics`, `screenshots`):
 * - Bounded queues (`MAX_LOG_QUEUE = 1000`, `MAX_EVENT_QUEUE = 200`)
 * - 5 s periodic flush with `AbortSignal.timeout(8_000)`
 * - Immediate flush on desync, match-end, and `pagehide`
 * - Chunked `session-logs` POSTs without `keepalive` to avoid 64 KiB cap rejections on backlogs
 * - Bounded `<= 16 KiB` `keepalive` on `desync-events`/`client-events` so in-flight small reports survive unload and `pagehide` skips them
 * - Bounded `<= 60 KiB` `pagehide` `keepalive` + `sendBeacon(url, Blob)` exit flush for unsent/idempotent/non-keepalive items
 */
export function createObservabilityBatcher(opts: ObservabilityBatcherOptions): ObservabilityBatcherHandle {
  const encoder = new TextEncoder();
  const timeoutMs = Math.max(1, opts.timeoutMs ?? OBSERVABILITY_FETCH_TIMEOUT_MS);
  const budgetCap = Math.max(256, opts.pagehideBudgetBytes ?? PAGEHIDE_BEACON_BUDGET_BYTES);
  const sendBeacon = opts.sendBeacon ?? defaultSendBeacon();
  const makeEpoch = () =>
    (opts.randomId ? opts.randomId() : (globalThis.crypto?.randomUUID?.() ?? `ep-${Date.now()}`)).slice(0, 64);

  let logEpoch = makeEpoch();
  let auditEpoch = makeEpoch();
  let [nextLogSeq, nextAuditSeq, disposed] = [0, 0, false];
  let flushInFlight: Promise<FlushReport> | null = null;
  let followUpNeeded = false;
  let followUpEndedBy: string | undefined;

  let sessionCtx: SessionLogContext | null = null;
  let pendingMetrics: MatchMetricsInput | null = null;
  const logQueue: QueuedLog[] = [];
  const eventQueue: ClientEventInput[] = [];
  const desyncQueue: DesyncEventInput[] = [];
  let inFlightKeepaliveBytes = 0;
  const inFlightKeepaliveDesyncs = new Set<DesyncEventInput>();
  const inFlightKeepaliveEvents = new Set<ClientEventInput>();

  const normUserAgent = opts.userAgent ? opts.userAgent.slice(0, 256) : undefined;
  const removeSent = <T>(queue: T[], sent: readonly T[]): void => {
    const sentSet = new Set(sent);
    const keep = queue.filter((item) => !sentSet.has(item));
    queue.length = 0;
    queue.push(...keep);
  };
  const byteLen = (s: string): number => encoder.encode(s).byteLength;

  const postJsonWithAuth = async (
    url: string,
    token: string,
    bodyStr: string,
    keepalive: boolean,
  ): Promise<boolean> => {
    const { signal, cleanup } = makeTimeoutSignal(timeoutMs);
    try {
      const init: RequestInit = {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: bodyStr,
      };
      if (keepalive) init.keepalive = true;
      if (signal) init.signal = signal;
      return (await opts.fetchImpl(url, init)).ok;
    } catch {
      return false;
    } finally {
      cleanup();
    }
  };

  const nextLogBatch = (items: readonly QueuedLog[], maxBytes: number): QueuedLog[] => {
    const head = items[0]!;
    const headCtx = head.ctx ?? sessionCtx;
    if (!headCtx) return [];
    const batch: QueuedLog[] = [];
    for (const item of items) {
      const itemCtx = item.ctx ?? sessionCtx;
      if (!itemCtx || itemCtx.matchId !== headCtx.matchId || itemCtx.attemptId !== headCtx.attemptId) break;
      if (item.logEpoch !== head.logEpoch || item.auditEpoch !== head.auditEpoch) break;
      batch.push(item);
      if (batch.length > 1) {
        if (groupLogChunks(batch).length > 32) {
          batch.pop();
          break;
        }
        const probe = buildSessionLogsPayload(opts.roomId, headCtx, head.logEpoch, head.auditEpoch, batch);
        if (byteLen(JSON.stringify(probe)) > maxBytes) {
          batch.pop();
          break;
        }
      }
      if (batch.length >= 1000) break;
    }
    return batch;
  };

  const runFlush = async (endedBy?: string): Promise<FlushReport> => {
    if (disposed) return { sent: 0, bytesUsed: 0, usedBeacon: 0 };
    const token = opts.getReconnectToken();
    if (!token) return { sent: 0, bytesUsed: 0, usedBeacon: 0 };
    let sent = 0;
    let bytesUsed = 0;

    if (pendingMetrics) {
      const snap = pendingMetrics;
      const { endedBy: mEnd, ...mRest } = snap;
      const endTag = cleanEndedBy(mEnd) ?? cleanEndedBy(endedBy);
      const body: MatchMetricsPayload = endTag
        ? { roomId: opts.roomId, ...mRest, endedBy: endTag }
        : { roomId: opts.roomId, ...mRest };
      const bodyStr = JSON.stringify(body);
      if (await postJsonWithAuth('/api/v2/observability/match-metrics', token, bodyStr, false)) {
        if (pendingMetrics === snap) pendingMetrics = null;
        sent += 1;
        bytesUsed += byteLen(bodyStr);
      }
    }

    while (desyncQueue.length > 0 && !disposed) {
      const item = desyncQueue[0]!;
      const body: DesyncEventPayload = { roomId: opts.roomId, ...item };
      const bodyStr = JSON.stringify(body);
      const bytes = byteLen(bodyStr);
      const useKeepalive =
        bytes <= MAX_NORMAL_KEEPALIVE_BYTES && inFlightKeepaliveBytes + bytes <= MAX_NORMAL_KEEPALIVE_BYTES;
      if (useKeepalive) {
        inFlightKeepaliveBytes += bytes;
        inFlightKeepaliveDesyncs.add(item);
      }
      let ok = false;
      try {
        ok = await postJsonWithAuth('/api/v2/observability/desync-events', token, bodyStr, useKeepalive);
      } finally {
        if (useKeepalive) {
          inFlightKeepaliveBytes = Math.max(0, inFlightKeepaliveBytes - bytes);
          inFlightKeepaliveDesyncs.delete(item);
        }
      }
      if (!ok) break;
      removeSent(desyncQueue, [item]);
      sent += 1;
      bytesUsed += bytes;
    }

    while (eventQueue.length > 0 && !disposed) {
      const batch = eventQueue.slice(0, MAX_CLIENT_EVENTS_PER_BATCH);
      const body: ClientEventsPayload = { roomId: opts.roomId, events: batch };
      if (normUserAgent) body.userAgent = normUserAgent;
      const bodyStr = JSON.stringify(body);
      const bytes = byteLen(bodyStr);
      const useKeepalive =
        bytes <= MAX_NORMAL_KEEPALIVE_BYTES && inFlightKeepaliveBytes + bytes <= MAX_NORMAL_KEEPALIVE_BYTES;
      if (useKeepalive) {
        inFlightKeepaliveBytes += bytes;
        for (const ev of batch) inFlightKeepaliveEvents.add(ev);
      }
      let ok = false;
      try {
        ok = await postJsonWithAuth('/api/v2/observability/client-events', token, bodyStr, useKeepalive);
      } finally {
        if (useKeepalive) {
          inFlightKeepaliveBytes = Math.max(0, inFlightKeepaliveBytes - bytes);
          for (const ev of batch) inFlightKeepaliveEvents.delete(ev);
        }
      }
      if (!ok) break;
      removeSent(eventQueue, batch);
      sent += 1;
      bytesUsed += bytes;
    }

    let sentEndedByForCurrent = false;
    while (logQueue.length > 0 && !disposed) {
      const eligible = logQueue.filter((l) => (l.ctx ?? sessionCtx) !== null);
      if (eligible.length === 0) break;
      const batch = nextLogBatch(eligible, MAX_LOG_HTTP_BATCH_BYTES);
      const batchCtx = batch[0]!.ctx ?? sessionCtx!;
      const isCurrent =
        sessionCtx !== null && batchCtx.matchId === sessionCtx.matchId && batchCtx.attemptId === sessionCtx.attemptId;
      const body = buildSessionLogsPayload(
        opts.roomId,
        batchCtx,
        batch[0]!.logEpoch,
        batch[0]!.auditEpoch,
        batch,
        isCurrent ? endedBy : undefined,
      );
      const bodyStr = JSON.stringify(body);
      if (!(await postJsonWithAuth('/api/v2/observability/session-logs', token, bodyStr, false))) break;
      if (isCurrent && cleanEndedBy(endedBy)) sentEndedByForCurrent = true;
      removeSent(logQueue, batch);
      sent += 1;
      bytesUsed += byteLen(bodyStr);
    }

    if (!sentEndedByForCurrent && cleanEndedBy(endedBy) && sessionCtx && !disposed) {
      const body = buildSessionLogsPayload(opts.roomId, sessionCtx, logEpoch, auditEpoch, [], endedBy);
      const bodyStr = JSON.stringify(body);
      if (await postJsonWithAuth('/api/v2/observability/session-logs', token, bodyStr, false)) {
        sent += 1;
        bytesUsed += byteLen(bodyStr);
      }
    }
    return { sent, bytesUsed, usedBeacon: 0 };
  };

  const flush = (flushOpts?: { readonly endedBy?: string | undefined }): Promise<FlushReport> => {
    if (disposed) return Promise.resolve({ sent: 0, bytesUsed: 0, usedBeacon: 0 });
    const reqEndedBy = cleanEndedBy(flushOpts?.endedBy);
    if (flushInFlight) {
      followUpNeeded = true;
      if (reqEndedBy) followUpEndedBy = reqEndedBy;
      return flushInFlight.then((first) => {
        if (!followUpNeeded || disposed) return first;
        const nextEnd = followUpEndedBy;
        followUpNeeded = false;
        followUpEndedBy = undefined;
        return flush({ endedBy: nextEnd });
      });
    }
    const p = runFlush(reqEndedBy).finally(() => {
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
    const fetchBytes = byteLen(fetchJson);
    const beaconJson = JSON.stringify({ ...payload, reconnectToken: token });
    const beaconBytes = byteLen(beaconJson);
    if (beaconBytes > remaining) return { ok: false, bytes: 0, beaconed: 0 };

    const tryBeacon = (): boolean => {
      if (!sendBeacon || typeof Blob !== 'function') return false;
      const beaconUrl = opts.apiOrigin ? resolveApiUrl(url, { apiOrigin: opts.apiOrigin, wsOrigin: '' }) : url;
      try {
        return sendBeacon(beaconUrl, new Blob([beaconJson], { type: 'application/json' }));
      } catch {
        return false;
      }
    };

    let released = false;
    const releaseKeepalive = (): void => {
      if (!released) {
        released = true;
        inFlightKeepaliveBytes = Math.max(0, inFlightKeepaliveBytes - fetchBytes);
      }
    };
    inFlightKeepaliveBytes += fetchBytes;
    try {
      const p = opts.fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: fetchJson,
        keepalive: true,
      });
      void p.then(
        (res) => {
          releaseKeepalive();
          if (!res.ok && res.status >= 500) tryBeacon();
        },
        () => {
          releaseKeepalive();
          tryBeacon();
        },
      );
      return { ok: true, bytes: beaconBytes, beaconed: 0 };
    } catch {
      releaseKeepalive();
      const sentB = tryBeacon();
      return { ok: sentB, bytes: sentB ? beaconBytes : 0, beaconed: sentB ? 1 : 0 };
    }
  };

  const flushOnPageHide = (): FlushReport => {
    if (disposed) return { sent: 0, bytesUsed: 0, usedBeacon: 0 };
    const token = opts.getReconnectToken();
    if (!token) return { sent: 0, bytesUsed: 0, usedBeacon: 0 };
    // Subtract active in-flight keepalive bytes so combined normal + pagehide payloads stay within the 64 KiB cap.
    const effectiveCap = Math.max(0, budgetCap - inFlightKeepaliveBytes);
    let [remaining, sent, usedBeacon] = [effectiveCap, 0, 0];
    const take = (url: string, body: ObsPayload): boolean => {
      const r = dispatchPagehideItem(url, token, body, remaining);
      if (!r.ok) return false;
      remaining -= r.bytes;
      sent += 1;
      usedBeacon += r.beaconed;
      return true;
    };

    // Skip small in-flight desync/event batches already sent with keepalive:true so pagehide never duplicates them;
    // resend metrics (upsert), logs (epoch/seq deduped), and any oversized non-keepalive batches over the exit path.
    if (pendingMetrics) {
      const snap = pendingMetrics;
      const { endedBy: mEnd, ...mRest } = snap;
      const metricsBody: MatchMetricsPayload = {
        roomId: opts.roomId,
        ...mRest,
        endedBy: cleanEndedBy(mEnd) ?? 'pagehide',
      };
      if (take('/api/v2/observability/match-metrics', metricsBody) && pendingMetrics === snap) {
        pendingMetrics = null;
      }
    }
    for (const item of desyncQueue.filter((d) => !inFlightKeepaliveDesyncs.has(d))) {
      if (!take('/api/v2/observability/desync-events', { roomId: opts.roomId, ...item })) break;
      removeSent(desyncQueue, [item]);
    }
    const pendingEvents = eventQueue.filter((e) => !inFlightKeepaliveEvents.has(e));
    if (pendingEvents.length > 0 && remaining > 128) {
      for (let batch = pendingEvents.slice(-MAX_CLIENT_EVENTS_PER_BATCH); batch.length > 0;) {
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
    const eligibleLogs = logQueue.filter((l) => (l.ctx ?? sessionCtx) !== null);
    if (eligibleLogs.length > 0 && remaining > 256) {
      const firstCtx = eligibleLogs[0]!.ctx ?? sessionCtx!;
      const groupLogs = eligibleLogs
        .filter(
          (l) =>
            (l.ctx ?? sessionCtx)?.matchId === firstCtx.matchId &&
            (l.ctx ?? sessionCtx)?.attemptId === firstCtx.attemptId &&
            l.logEpoch === eligibleLogs[0]!.logEpoch &&
            l.auditEpoch === eligibleLogs[0]!.auditEpoch,
        )
        .slice(-100);
      for (let slice = groupLogs; slice.length > 0;) {
        const body = buildSessionLogsPayload(
          opts.roomId,
          firstCtx,
          slice[0]!.logEpoch,
          slice[0]!.auditEpoch,
          slice,
          'pagehide',
        );
        if ((body.chunks?.length ?? 0) <= 32 && take('/api/v2/observability/session-logs', body)) {
          removeSent(logQueue, slice);
          break;
        }
        if (slice.length === 1) break;
        slice = slice.slice(Math.ceil(slice.length / 2));
      }
    }
    return { sent, bytesUsed: effectiveCap - remaining, usedBeacon };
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
      if (sessionCtx && (sessionCtx.matchId !== ctx.matchId || sessionCtx.attemptId !== ctx.attemptId)) {
        logEpoch = makeEpoch();
        auditEpoch = makeEpoch();
        [nextLogSeq, nextAuditSeq] = [0, 0];
      }
      sessionCtx = ctx;
    },
    enqueueLog(entry, kind = 'log') {
      if (disposed) return;
      const seq = kind === 'audit' ? nextAuditSeq++ : nextLogSeq++;
      if (logQueue.length >= MAX_LOG_QUEUE) logQueue.shift();
      logQueue.push({ kind, seq, entry, ctx: sessionCtx, logEpoch, auditEpoch });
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
