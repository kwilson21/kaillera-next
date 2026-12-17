import { gunzipSync } from 'fflate';
import type { KrecHeader, KrecLifecycle } from '../../shared/protocol/krec-schemas.ts';
import type { GameMode } from '../../shared/protocol/room-schemas.ts';
import { setShown } from './dom-visibility.ts';
import { encodeSharedRmgkKrecBundle } from './krec-upload-helpers.ts';
import type { KrecRecorder } from './krec-v2.ts';

export const DEFAULT_MAX_STORE_MATCHES = 32;
export const DEFAULT_MAX_STORE_BYTES = 16 * 1024 * 1024;
export const MATCH_KREC_UPLOAD_TIMEOUT_MS = 15_000;
const ZERO_SHA256 = '0'.repeat(64);
const MAX_FINALIZED_ATTEMPTS = 256;

export interface StoredMatchKrec {
  readonly attemptId: number;
  readonly matchId: string;
  readonly mode: GameMode;
  readonly romSha256: string;
  readonly gameName: string;
  readonly coldBoot: boolean;
  readonly truncated: boolean;
  readonly allPlayersConsented: boolean;
  readonly anyContributorWithdrawn: boolean;
  readonly gzBytes: Uint8Array;
  readonly createdAtMs: number;
}

export interface MatchKrecStoreOptions {
  readonly maxMatches?: number | undefined;
  readonly maxBytes?: number | undefined;
}

export interface MatchKrecStore {
  put(entry: StoredMatchKrec): boolean;
  has(attemptId: number): boolean;
  peek(attemptId: number): StoredMatchKrec | null;
  get(attemptId: number): StoredMatchKrec | null;
  extractRawKrec(attemptId: number): Uint8Array | null;
  markFinalized(attemptId: number): boolean;
  isFinalized(attemptId: number): boolean;
  list(): readonly StoredMatchKrec[];
  getStats(): { readonly count: number; readonly totalBytes: number };
  clear(): void;
}

/** Bounded LRU store holding per-attempt gzipped RMG-K `KRC1` `.krec` snapshots. */
export function createMatchKrecStore(opts: MatchKrecStoreOptions = {}): MatchKrecStore {
  const maxMatches = Math.max(1, Math.trunc(opts.maxMatches ?? DEFAULT_MAX_STORE_MATCHES));
  const maxBytes = Math.max(1, Math.trunc(opts.maxBytes ?? DEFAULT_MAX_STORE_BYTES));
  const entries = new Map<number, StoredMatchKrec>();
  const finalized = new Set<number>();
  let totalBytes = 0;

  const evictOldest = (): void => {
    for (const [id, item] of entries) {
      if (entries.size <= maxMatches && totalBytes <= maxBytes) break;
      entries.delete(id);
      totalBytes -= item.gzBytes.byteLength;
    }
  };

  return {
    put(entry) {
      if (entry.attemptId <= 0 || entry.gzBytes.byteLength > maxBytes) return false;
      const existing = entries.get(entry.attemptId);
      if (existing) {
        entries.delete(entry.attemptId);
        totalBytes -= existing.gzBytes.byteLength;
      }
      entries.set(entry.attemptId, entry);
      totalBytes += entry.gzBytes.byteLength;
      evictOldest();
      return entries.has(entry.attemptId);
    },
    has: (attemptId) => entries.has(attemptId),
    peek: (attemptId) => entries.get(attemptId) ?? null,
    get(attemptId) {
      const existing = entries.get(attemptId);
      if (!existing) return null;
      entries.delete(attemptId);
      entries.set(attemptId, existing);
      return existing;
    },
    extractRawKrec(attemptId) {
      const entry = this.get(attemptId);
      if (!entry) return null;
      try {
        return gunzipSync(entry.gzBytes);
      } catch {
        return null;
      }
    },
    markFinalized(attemptId) {
      if (attemptId <= 0 || finalized.has(attemptId)) return false;
      if (finalized.size >= MAX_FINALIZED_ATTEMPTS) {
        const oldest = finalized.values().next().value;
        if (oldest !== undefined) finalized.delete(oldest);
      }
      finalized.add(attemptId);
      return true;
    },
    isFinalized: (attemptId) => finalized.has(attemptId),
    list: () => [...entries.values()].reverse(),
    getStats: () => ({ count: entries.size, totalBytes }),
    clear() {
      entries.clear();
      finalized.clear();
      totalBytes = 0;
    },
  };
}

export interface SnapshotAttemptOptions {
  readonly store: MatchKrecStore;
  readonly recorder: KrecRecorder | null;
  readonly attemptId: number;
  readonly matchId: string;
  readonly mode: GameMode;
  readonly romSha256: string;
  readonly delay: number;
  readonly playerCount: number;
  readonly localSlot: number;
  readonly coreBuildId: string | null;
  readonly coldBoot: boolean;
  readonly recordsTruncated: boolean;
  readonly allPlayersConsented: boolean;
  readonly anyContributorWithdrawn: boolean;
  readonly gameName: string;
  readonly playerNames: readonly string[];
  readonly sessionSaveBytes: Uint8Array | null;
  readonly roomId: string;
  readonly fetchImpl: typeof fetch;
  readonly getReconnectToken: () => string | null;
  readonly nowMs?: (() => number) | undefined;
  readonly keepalive?: boolean | undefined;
  readonly onUploaded?: ((attemptId: number) => void) | undefined;
}

export interface SnapshotAttemptResult {
  readonly snapshotted: boolean;
  readonly uploadPromise: Promise<boolean>;
}

const isValidHex64 = (value: string | null): value is string =>
  typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

async function uploadMatchKrecGz(opts: SnapshotAttemptOptions, gzBytes: Uint8Array): Promise<boolean> {
  const token = opts.getReconnectToken();
  if (!token) return false;
  const copy = new Uint8Array(new ArrayBuffer(gzBytes.byteLength));
  copy.set(gzBytes);
  const url = `/api/v2/rooms/${encodeURIComponent(opts.roomId)}/matches/${opts.attemptId}/krec`;
  const init: RequestInit = {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/gzip',
    },
    body: copy,
  };
  if (opts.keepalive && copy.byteLength <= 56 * 1024) init.keepalive = true;
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    init.signal = AbortSignal.timeout(MATCH_KREC_UPLOAD_TIMEOUT_MS);
  }
  try {
    const res = await opts.fetchImpl(url, init);
    if (res.status === 409) {
      opts.onUploaded?.(opts.attemptId);
      return false;
    }
    if (!res.ok) return false;
    opts.onUploaded?.(opts.attemptId);
    return true;
  } catch {
    return false;
  }
}

/**
 * Idempotently snapshots the active attempt into `MatchKrecStore` (for any non-streaming
 * match with recorded frames) and fires `POST /api/v2/rooms/:roomId/matches/:attemptId/krec`
 * strictly when ADR D15 cold-boot + active all-player consent + non-truncated invariants hold.
 */
export function snapshotAndMaybeUploadMatchKrec(opts: SnapshotAttemptOptions): SnapshotAttemptResult {
  if (opts.attemptId <= 0 || !opts.store.markFinalized(opts.attemptId)) {
    return { snapshotted: false, uploadPromise: Promise.resolve(false) };
  }
  if (opts.mode === 'streaming' || !opts.recorder || opts.recorder.getRecordCount() === 0) {
    return { snapshotted: false, uploadPromise: Promise.resolve(false) };
  }
  const truncated = opts.recordsTruncated || opts.recorder.getDroppedCounts().records > 0;
  const validSlot = Number.isInteger(opts.localSlot) && opts.localSlot >= 0 && opts.localSlot <= 3 ? opts.localSlot : 0;
  const validCoreBuildId = isValidHex64(opts.coreBuildId) ? opts.coreBuildId : ZERO_SHA256;
  let gzBytes: Uint8Array;
  try {
    const bundle = encodeSharedRmgkKrecBundle({
      appName: 'Kaillera-Next v2',
      gameName: opts.gameName || opts.romSha256,
      playerNumber: validSlot + 1,
      numPlayers: Math.max(1, Math.min(4, opts.playerCount)),
      playerNames: opts.playerNames,
      records: opts.recorder.getRecords(),
      sessionSaveBytes: opts.sessionSaveBytes,
      metadata: {
        matchId: opts.matchId,
        attemptId: opts.attemptId,
        romSha256: opts.romSha256,
        coreBuildId: validCoreBuildId,
        delay: Math.max(0, Math.min(12, opts.delay)),
        sessionSaveHash: null,
      },
    });
    gzBytes = bundle.gz;
  } catch {
    return { snapshotted: false, uploadPromise: Promise.resolve(false) };
  }

  const stored = opts.store.put({
    attemptId: opts.attemptId,
    matchId: opts.matchId,
    mode: opts.mode,
    romSha256: opts.romSha256,
    gameName: opts.gameName || opts.romSha256,
    coldBoot: opts.coldBoot,
    truncated,
    allPlayersConsented: opts.allPlayersConsented,
    anyContributorWithdrawn: opts.anyContributorWithdrawn,
    gzBytes,
    createdAtMs: opts.nowMs ? opts.nowMs() : Date.now(),
  });
  if (!stored) {
    return { snapshotted: false, uploadPromise: Promise.resolve(false) };
  }

  const uploadEligible = opts.allPlayersConsented && !opts.anyContributorWithdrawn && opts.coldBoot && !truncated;
  if (!uploadEligible) {
    return { snapshotted: true, uploadPromise: Promise.resolve(false) };
  }
  return { snapshotted: true, uploadPromise: uploadMatchKrecGz(opts, gzBytes) };
}

export interface ToolbarExportButtonState {
  readonly disposed: boolean;
  readonly hasRecorder: boolean;
  readonly hasActiveConsent: boolean;
  readonly coldBoot: boolean;
  readonly activeMode: GameMode;
  readonly recordsTruncated: boolean;
  readonly droppedRecords: number;
}

/** Syncs `#toolbar-export-krec` visibility and explanatory tooltip via `setShown`. */
export function syncToolbarExportButton(btn: HTMLElement | null, s: ToolbarExportButtonState): void {
  if (!btn) return;
  const eligible =
    !s.disposed &&
    s.hasRecorder &&
    s.hasActiveConsent &&
    s.coldBoot &&
    s.activeMode !== 'streaming' &&
    !s.recordsTruncated &&
    s.droppedRecords === 0;
  setShown(btn, eligible);
  btn.setAttribute('aria-disabled', String(!eligible));
  const title = eligible
    ? 'Export full replay (.krec)'
    : s.activeMode === 'streaming'
      ? 'Replay export is unavailable for streaming matches'
      : s.recordsTruncated
        ? 'Replay export is unavailable once earliest frames roll out of memory'
        : 'Requires all-player consent on cold boot';
  btn.setAttribute('title', title);
}

export interface SharedExportCheckInput {
  readonly recorder: KrecRecorder | null;
  readonly hasActiveConsent: boolean;
  readonly coldBoot: boolean;
  readonly activeMode: GameMode;
  readonly recordsTruncated: boolean;
}

export type SharedExportCheckResult =
  | { readonly ok: true; readonly records: ReturnType<KrecRecorder['getRecords']> }
  | { readonly ok: false; readonly reason: string; readonly message: string; readonly truncatedNow?: boolean };

/** Validates ADR D15 preconditions before encoding and uploading a manual shared `.krec`. */
export function validateSharedExportPrecondition(input: SharedExportCheckInput): SharedExportCheckResult {
  if (!input.hasActiveConsent) {
    return {
      ok: false,
      reason: 'consent-withdrawn-or-missing',
      message: 'Replay export requires all-player active consent.',
    };
  }
  if (!input.coldBoot) {
    return { ok: false, reason: 'cold-boot-required', message: 'Replay export requires a cold-boot match.' };
  }
  if (input.activeMode === 'streaming') {
    return {
      ok: false,
      reason: 'streaming-unsupported',
      message: 'Replay export is unavailable for streaming matches.',
    };
  }
  if (!input.recorder || input.recordsTruncated || input.recorder.getDroppedCounts().records > 0) {
    return {
      ok: false,
      reason: 'recording-truncated',
      message: 'Replay recording exceeded the in-memory ring and cannot export from boot.',
    };
  }
  const records = input.recorder.getRecords();
  if (input.recorder.getDroppedCounts().records > 0) {
    return {
      ok: false,
      reason: 'recording-truncated',
      message: 'Replay recording exceeded the in-memory ring and cannot export from boot.',
      truncatedNow: true,
    };
  }
  return { ok: true, records };
}

export interface KrecRuntimeAttemptFields {
  attemptId: number;
  matchId: string;
  romSha256: string;
  delay: number;
  playerCount: number;
  localSlot: number;
  mode: GameMode;
  coldBoot: boolean;
  recordsTruncated: boolean;
  hasMismatch: boolean;
  allPlayersConsented: boolean;
  attemptAnyWithdrawn: boolean;
  cachedSessionSave: Uint8Array | null;
}

/** Resets mutable per-attempt tracking fields in `KrecRuntimeAttemptFields` for a new attempt. */
export function resetAttemptState(
  st: KrecRuntimeAttemptFields,
  info: {
    readonly attemptId: number;
    readonly matchId: string;
    readonly romSha256: string;
    readonly delay: number;
    readonly playerCount: number;
    readonly localSlot: number;
    readonly coldBoot?: boolean | undefined;
    readonly mode?: GameMode | undefined;
  },
  roomWithdrawn: boolean,
): void {
  Object.assign(st, {
    attemptId: info.attemptId,
    matchId: info.matchId,
    romSha256: info.romSha256,
    delay: info.delay,
    playerCount: info.playerCount,
    localSlot: info.localSlot,
    mode: info.mode ?? 'rollback',
    coldBoot: info.coldBoot ?? true,
    recordsTruncated: false,
    hasMismatch: false,
    attemptAnyWithdrawn: roomWithdrawn,
    cachedSessionSave: null,
  });
}

/** Builds a schema-valid v2 `KrecHeader` with clamped delay/playerCount and combined checkpoint mode. */
export function buildKrecAttemptHeader(opts: {
  readonly lifecycle: KrecLifecycle;
  readonly matchId: string;
  readonly attemptId: number;
  readonly coreBuildId: string;
  readonly romSha256: string;
  readonly sessionSaveHash: string | null;
  readonly delay: number;
  readonly playerCount: number;
  readonly coldBoot: boolean;
  readonly allPlayersConsented: boolean;
  readonly createdAtIso: string;
}): KrecHeader {
  return {
    schemaVersion: 2,
    lifecycle: opts.lifecycle,
    matchId: opts.matchId,
    attemptId: opts.attemptId,
    coreBuildId: opts.coreBuildId,
    romSha256: opts.romSha256,
    sessionSaveHash: opts.sessionSaveHash,
    delay: Math.max(0, Math.min(12, opts.delay)),
    playerCount: Math.max(1, Math.min(4, opts.playerCount)),
    coldBoot: opts.coldBoot,
    allPlayersConsented: opts.allPlayersConsented,
    checkpointHashMode: 'combined',
    createdAtIso: opts.createdAtIso,
  };
}

/** Builds the initial diagnostics `KrecHeader` from `KrecRuntimeAttemptFields`. */
export function buildDiagAttemptHeader(
  st: KrecRuntimeAttemptFields,
  launchCoreBuildId: string | null | undefined,
  createdAtIso: string,
): KrecHeader {
  const candidate = launchCoreBuildId ?? null;
  return buildKrecAttemptHeader({
    lifecycle: 'diagnostics',
    matchId: st.matchId,
    attemptId: st.attemptId,
    coreBuildId: isValidHex64(candidate) ? candidate : ZERO_SHA256,
    romSha256: st.romSha256,
    sessionSaveHash: null,
    delay: st.delay,
    playerCount: st.playerCount,
    coldBoot: st.coldBoot,
    allPlayersConsented: st.allPlayersConsented,
    createdAtIso,
  });
}

/** Returns a non-null abort reason if shared `.krec` export preconditions break mid-flight. */
export function checkSharedAbortReason(s: {
  readonly disposed: boolean;
  readonly hasActiveConsent: boolean;
  readonly coldBoot: boolean;
  readonly currentAttemptId: number;
  readonly startAttemptId: number;
}): string | null {
  if (s.disposed || !s.hasActiveConsent) return 'consent-withdrawn-or-missing';
  if (!s.coldBoot) return 'cold-boot-required';
  return s.currentAttemptId !== s.startAttemptId ? 'attempt-changed' : null;
}

/** Encodes a shared RMG-K `KRC1` bundle with `RMGKMETA` trailer. */
export function encodeSharedLifecycleBundle(opts: {
  readonly gameName: string;
  readonly validSlot: number | undefined;
  readonly playerCount: number;
  readonly playerNames: readonly string[] | undefined;
  readonly records: ReturnType<KrecRecorder['getRecords']>;
  readonly sessionSaveBytes: Uint8Array | null;
  readonly matchId: string;
  readonly attemptId: number;
  readonly romSha256: string;
  readonly coreBuildId: string;
  readonly delay: number;
  readonly sessionSaveHash: string | null;
}) {
  return encodeSharedRmgkKrecBundle({
    appName: 'Kaillera-Next v2',
    gameName: opts.gameName,
    playerNumber: opts.validSlot !== undefined ? opts.validSlot + 1 : 1,
    numPlayers: opts.playerCount,
    playerNames: opts.playerNames,
    records: opts.records,
    sessionSaveBytes: opts.sessionSaveBytes,
    metadata: {
      matchId: opts.matchId,
      attemptId: opts.attemptId,
      romSha256: opts.romSha256,
      coreBuildId: opts.coreBuildId,
      delay: opts.delay,
      sessionSaveHash: opts.sessionSaveHash,
    },
  });
}
