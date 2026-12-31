import { RoomMatchesResponseSchema, type RoomMatchSummary } from '../../shared/protocol/match-schemas.ts';
import type { RoomView } from '../../shared/protocol/room-schemas.ts';
import { setShown } from './dom-visibility.ts';
import { makeBoundedSignal, triggerKrecFileDownload } from './krec-upload-helpers.ts';
import type { MatchKrecStore } from './match-krec-store.ts';
import { PLAY_IDS } from './play-ids.ts';

const MATCH_HISTORY_FETCH_TIMEOUT_MS = 8_000;
const MATCH_KREC_DOWNLOAD_TIMEOUT_MS = 15_000;
const PENDING_KREC_POLL_MS = 1_500;
const PENDING_KREC_MAX_TICKS = 4;

export interface MatchHistoryBinderOptions {
  readonly doc: Document;
  readonly roomId: string;
  readonly fetchImpl: typeof fetch;
  readonly matchKrecStore: MatchKrecStore;
  readonly getAuthToken: () => string | null;
  readonly onToast?: ((message: string, tone?: 'warn' | 'info') => void) | undefined;
  readonly onDownload?: ((matchId: string, rawBytes: Uint8Array) => void) | undefined;
  readonly pollIntervalMs?: number | undefined;
}

export interface MatchHistoryBinderHandle {
  refresh(): Promise<void>;
  syncRoomView(view: RoomView): void;
  exportMatch(attemptId: number): Promise<boolean>;
  getMatches(): readonly RoomMatchSummary[];
  dispose(): void;
}

function formatDurationMs(durationMs: number): string {
  const totalSec = Math.max(0, Math.round(durationMs / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return mins > 0 ? `${mins}m ${secs}s` : `${secs}s`;
}

function formatPlayersLabel(match: RoomMatchSummary): string {
  if (match.players.length === 0) return 'Solo';
  const names: string[] = [];
  for (const player of match.players) {
    const label = player.name?.trim() || `P${player.slot + 1}`;
    names.push(label);
  }
  return names.join(', ');
}

function formatStatusLabel(match: RoomMatchSummary): string {
  const base = match.status === 'playing' ? 'In progress' : match.status === 'settled' ? 'Completed' : 'Ended';
  if (match.endedAtMs !== null && match.endedAtMs >= match.startedAtMs) {
    return `${base} · ${formatDurationMs(match.endedAtMs - match.startedAtMs)}`;
  }
  return base;
}

/**
 * Binds `#v2-match-history` in the lobby card to `GET /api/v2/rooms/:roomId/matches`
 * and per-match `.krec` exports from local `MatchKrecStore` or `GET .../krec`.
 */
export function mountMatchHistoryBinder(opts: MatchHistoryBinderOptions): MatchHistoryBinderHandle {
  const { doc, roomId, fetchImpl, matchKrecStore, getAuthToken, onToast, onDownload } = opts;
  const lifecycleAc = new AbortController();
  const rootEl = doc.getElementById(PLAY_IDS.matchHistory);
  const countEl = doc.getElementById(PLAY_IDS.matchHistoryCount);
  const listEl = doc.getElementById(PLAY_IDS.matchHistoryList);
  const emptyEl = doc.getElementById(PLAY_IDS.matchHistoryEmpty);

  let disposed = false;
  let fetchSeq = 0;
  let hasSyncedOnce = false;
  let prevState: RoomView['state'] | null = null;
  let prevAttemptId = 0;
  let currentMatches: readonly RoomMatchSummary[] = [];
  const unavailableServerAttempts = new Set<number>();
  const inFlightExports = new Set<number>();
  const rowButtons = new Map<number, HTMLButtonElement>();
  const rowDetach: Array<() => void> = [];
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let pollTicks = 0;

  const stopPendingPoll = (): void => {
    if (pollTimer !== null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    pollTicks = 0;
  };

  const clearRowListeners = (): void => {
    while (rowDetach.length > 0) rowDetach.pop()?.();
    rowButtons.clear();
  };

  const deliverDownload = (matchId: string, rawBytes: Uint8Array): void => {
    if (onDownload) onDownload(matchId, rawBytes);
    else triggerKrecFileDownload(doc, matchId, rawBytes);
  };

  const exportMatch = async (attemptId: number): Promise<boolean> => {
    if (disposed || inFlightExports.has(attemptId)) return false;
    const match = currentMatches.find((m) => m.attemptId === attemptId);
    if (!match || match.mode === 'streaming') return false;

    const localBytes = matchKrecStore.extractRawKrec(attemptId);
    if (localBytes) {
      deliverDownload(match.matchId, localBytes);
      onToast?.('Replay exported (.krec)!', 'info');
      return true;
    }

    if (!match.krecAvailable || unavailableServerAttempts.has(attemptId)) return false;
    const token = getAuthToken();
    if (!token) {
      onToast?.('Room token unavailable for replay download.', 'warn');
      return false;
    }

    inFlightExports.add(attemptId);
    const startBtn = rowButtons.get(attemptId) ?? null;
    if (startBtn) startBtn.disabled = true;
    try {
      const signal = makeBoundedSignal(lifecycleAc.signal, MATCH_KREC_DOWNLOAD_TIMEOUT_MS);
      const url = `/api/v2/rooms/${encodeURIComponent(roomId)}/matches/${attemptId}/krec`;
      const init: RequestInit = {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
      };
      if (signal) init.signal = signal;
      const res = await fetchImpl(url, init);
      if (disposed) return false;
      const activeBtn = rowButtons.get(attemptId) ?? null;
      if (res.status === 404) {
        unavailableServerAttempts.add(attemptId);
        if (activeBtn) {
          activeBtn.disabled = true;
          activeBtn.setAttribute?.('title', 'Replay expired or unavailable');
        }
        onToast?.('Replay expired or unavailable.', 'warn');
        return false;
      }
      if (res.status === 403) {
        if (activeBtn) activeBtn.disabled = false;
        onToast?.('Replay access requires an updated room session.', 'warn');
        void refresh();
        return false;
      }
      if (!res.ok) {
        if (activeBtn) activeBtn.disabled = false;
        onToast?.('Unable to download replay.', 'warn');
        return false;
      }
      const rawBytes = new Uint8Array(await res.arrayBuffer());
      const doneBtn = rowButtons.get(attemptId) ?? null;
      if (disposed || rawBytes.byteLength === 0) {
        if (doneBtn && !disposed) doneBtn.disabled = false;
        return false;
      }
      deliverDownload(match.matchId, rawBytes);
      if (doneBtn) doneBtn.disabled = false;
      onToast?.('Replay exported (.krec)!', 'info');
      return true;
    } catch {
      const errBtn = rowButtons.get(attemptId) ?? null;
      if (errBtn && !disposed) errBtn.disabled = false;
      if (!disposed) onToast?.('Unable to download replay.', 'warn');
      return false;
    } finally {
      inFlightExports.delete(attemptId);
    }
  };

  const renderMatches = (matches: readonly RoomMatchSummary[]): void => {
    currentMatches = matches;
    clearRowListeners();
    if (countEl) countEl.textContent = String(matches.length);
    const hasMatches = matches.length > 0;
    setShown(emptyEl, !hasMatches);
    setShown(listEl, hasMatches);
    if (!listEl || typeof doc.createElement !== 'function') return;
    if (!hasMatches) {
      listEl.replaceChildren?.();
      return;
    }

    const fragmentNodes: HTMLElement[] = [];
    for (const match of matches) {
      const item = doc.createElement('li');
      item.className = 'kn-match-item';
      item.setAttribute?.('data-attempt-id', String(match.attemptId));

      const info = doc.createElement('div');
      info.className = 'kn-match-info';

      const title = doc.createElement('div');
      title.className = 'kn-match-title';
      const gameLabel = match.gameTitle?.trim() || match.romName?.trim() || match.gameId?.trim() || 'N64 Match';
      title.textContent = `#${match.attemptId} · ${match.mode} · ${gameLabel}`;

      const meta = doc.createElement('div');
      meta.className = 'kn-match-meta';
      const localEntry = matchKrecStore.peek(match.attemptId);
      const localNote =
        localEntry && match.mode !== 'streaming'
          ? localEntry.truncated
            ? ' · Local partial'
            : !localEntry.coldBoot
              ? ' · Local warm boot'
              : ''
          : '';
      meta.textContent = `${formatPlayersLabel(match)} · ${formatStatusLabel(match)}${localNote}`;

      info.append?.(title, meta);

      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.className = 'small-btn kn-match-export-btn';
      btn.textContent = 'Export .krec';
      btn.setAttribute?.('data-attempt-id', String(match.attemptId));

      const isStreaming = match.mode === 'streaming';
      const hasLocal = !isStreaming && localEntry !== null;
      const serverExpired = unavailableServerAttempts.has(match.attemptId);
      const hasServer = !isStreaming && match.krecAvailable && !serverExpired;
      btn.disabled = !(hasLocal || hasServer) || inFlightExports.has(match.attemptId);

      const btnTitle = isStreaming
        ? 'Replay export is unavailable for streaming matches'
        : serverExpired
          ? 'Replay expired or unavailable'
          : hasLocal
            ? localEntry.truncated
              ? 'Export partial local replay (.krec) — earliest frames rolled out of memory'
              : !localEntry.coldBoot
                ? 'Export local warm-boot replay (.krec)'
                : 'Export replay (.krec)'
            : hasServer
              ? 'Download replay (.krec)'
              : (match.krecUnavailableReason ?? 'Replay unavailable');
      btn.setAttribute?.('title', btnTitle);

      if (typeof btn.addEventListener === 'function') {
        const onClick = (): void => {
          void exportMatch(match.attemptId);
        };
        btn.addEventListener('click', onClick);
        rowDetach.push(() => btn.removeEventListener('click', onClick));
      }
      rowButtons.set(match.attemptId, btn);

      item.append?.(info, btn);
      fragmentNodes.push(item);
    }
    listEl.replaceChildren?.(...fragmentNodes);
    const hasPendingServer = matches.some(
      (m) =>
        m.status !== 'playing' &&
        m.mode !== 'streaming' &&
        !m.krecAvailable &&
        (m.krecUnavailableReason ?? null) === null &&
        !unavailableServerAttempts.has(m.attemptId) &&
        matchKrecStore.peek(m.attemptId) === null,
    );
    if (!hasPendingServer || (prevState !== null && prevState !== 'lobby')) {
      stopPendingPoll();
    } else if (pollTimer === null && !disposed) {
      pollTicks = 0;
      const intervalMs = Math.max(5, opts.pollIntervalMs ?? PENDING_KREC_POLL_MS);
      pollTimer = setInterval(() => {
        if (disposed || pollTicks >= PENDING_KREC_MAX_TICKS) {
          stopPendingPoll();
          return;
        }
        pollTicks += 1;
        void refresh();
      }, intervalMs);
    }
  };

  const refresh = async (): Promise<void> => {
    if (disposed || !rootEl) return;
    const seq = ++fetchSeq;
    const signal = makeBoundedSignal(lifecycleAc.signal, MATCH_HISTORY_FETCH_TIMEOUT_MS);
    try {
      const url = `/api/v2/rooms/${encodeURIComponent(roomId)}/matches`;
      const init: RequestInit = { method: 'GET', cache: 'no-store' };
      const token = getAuthToken();
      if (token) init.headers = { Authorization: `Bearer ${token}` };
      if (signal) init.signal = signal;
      const res = await fetchImpl(url, init);
      if (disposed || seq !== fetchSeq || !res.ok) return;
      const parsed = RoomMatchesResponseSchema.safeParse(await res.json());
      if (!parsed.success || disposed || seq !== fetchSeq) return;
      renderMatches(parsed.data.matches);
    } catch {
      // Non-fatal lobby history fetch failure.
    }
  };

  renderMatches([]);

  if (typeof doc.addEventListener === 'function') {
    doc.addEventListener(
      'click',
      (ev) => {
        const target = ev.target;
        if (
          typeof Element !== 'undefined' &&
          target instanceof Element &&
          target.closest('.kn-lobby-tab[data-lobby-tab="matches"]')
        ) {
          void refresh();
        }
      },
      { signal: lifecycleAc.signal },
    );
  }

  return {
    refresh,
    syncRoomView(view) {
      if (disposed) return;
      const enteringLobby = prevState !== null && prevState !== 'lobby' && view.state === 'lobby';
      const attemptChanged = view.attemptId > 0 && view.attemptId !== prevAttemptId;
      const firstNonEmptyMount = !hasSyncedOnce && view.attemptId > 0;
      hasSyncedOnce = true;
      prevState = view.state;
      prevAttemptId = view.attemptId;
      if (view.state !== 'lobby') stopPendingPoll();
      if (firstNonEmptyMount || (enteringLobby && view.attemptId > 0) || attemptChanged) {
        void refresh();
      }
    },
    exportMatch,
    getMatches: () => currentMatches,
    dispose() {
      if (disposed) return;
      disposed = true;
      stopPendingPoll();
      lifecycleAc.abort();
      clearRowListeners();
      currentMatches = [];
    },
  };
}
