export const MAX_TOASTS = 3;
export const INFO_TOAST_DEADLINE_MS = 4_000;
export const WARN_TOAST_DEADLINE_MS = 6_000;

export type ToastTone = 'info' | 'success' | 'warn' | 'error';
export type MatchRecoveryPhase = 'recovering' | 'resumed' | 'unresolved';

export interface ToastRecord {
  readonly id: string;
  readonly key: string;
  readonly matchId: string | null;
  readonly tone: ToastTone;
  readonly message: string;
  readonly deadlineMs: number;
}

export interface EnqueueToastInput {
  readonly message: string;
  readonly tone?: ToastTone | undefined;
  readonly key?: string | undefined;
  readonly matchId?: string | null | undefined;
  readonly isFocused?: ((id: string) => boolean) | undefined;
}

export interface EnqueueToastResult {
  readonly action: 'ignored' | 'unchanged' | 'added' | 'replaced';
  readonly toast: ToastRecord | null;
  readonly evictedIds: readonly string[];
}

export interface InfoHudPeer {
  readonly slot: number;
  readonly rttMs: number | null;
}

export type InfoHudInputType = 'Gamepad' | 'Keyboard' | 'Touch';

export interface InfoHudStats {
  readonly fps: number | null;
  readonly frame: number | null;
  readonly rollbacks: number | null;
  readonly predictions?: number | null | undefined;
  readonly resyncCount?: number | null | undefined;
  readonly codec?: string | null | undefined;
  readonly resolution?: string | null | undefined;
  readonly bitrateMbps?: number | null | undefined;
  readonly jitterMs?: number | null | undefined;
  readonly lossPct?: number | null | undefined;
  readonly pingMs?: number | null | undefined;
}

export interface InfoHudInput extends InfoHudStats {
  readonly roomId: string;
  readonly mode: string;
  readonly delay: number;
  readonly peers: readonly InfoHudPeer[];
  readonly inputType?: InfoHudInputType | undefined;
  readonly playerCount?: number | undefined;
  readonly resyncEnabled?: boolean | undefined;
}

export interface InfoHudView {
  readonly header: string;
  readonly stats: string;
  readonly peersLines: readonly string[];
}

export const isWarningTone = (tone: ToastTone): boolean => tone === 'warn' || tone === 'error';
export const toastDeadlineMs = (tone: ToastTone): number =>
  isWarningTone(tone) ? WARN_TOAST_DEADLINE_MS : INFO_TOAST_DEADLINE_MS;

/** Pure toast queue enforcing MAX_TOASTS = 3, per-(matchId, key) dedupe, passive-first eviction, and match isolation. */
export class ToastQueueModel {
  private matchId: string | null = null;
  private readonly toasts = new Map<string, ToastRecord>();

  getMatchId = (): string | null => this.matchId;
  size = (): number => this.toasts.size;
  list = (): readonly ToastRecord[] => [...this.toasts.values()];
  removeById = (id: string): boolean => this.toasts.delete(id);
  dismiss = (key: string, matchId: string | null = null): string | null => {
    const id = JSON.stringify([matchId, key]);
    return this.toasts.delete(id) ? id : null;
  };
  clearAll = (): readonly string[] => {
    const evicted = [...this.toasts.keys()];
    this.toasts.clear();
    return evicted;
  };

  clearForMatchChange(nextMatchId: string | null): readonly string[] {
    if (nextMatchId === this.matchId) return [];
    this.matchId = nextMatchId;
    const evicted: string[] = [];
    for (const [id, toast] of this.toasts) {
      if (toast.matchId !== null && toast.matchId !== nextMatchId) {
        this.toasts.delete(id);
        evicted.push(id);
      }
    }
    return evicted;
  }

  enqueue(input: EnqueueToastInput): EnqueueToastResult {
    const matchId = input.matchId ?? null;
    if (matchId !== null && matchId !== this.matchId) return { action: 'ignored', toast: null, evictedIds: [] };
    const tone = input.tone ?? 'info';
    const key = input.key ?? input.message;
    const id = JSON.stringify([matchId, key]);
    const previous = this.toasts.get(id);
    if (previous && previous.message === input.message && previous.tone === tone) {
      return { action: 'unchanged', toast: previous, evictedIds: [] };
    }
    const evictedIds: string[] = [];
    if (previous) {
      this.toasts.delete(id);
      evictedIds.push(id);
    } else if (this.toasts.size >= MAX_TOASTS) {
      let evictId: string | null = null;
      for (const [candId, toast] of this.toasts) {
        if (input.isFocused?.(candId)) continue;
        if (evictId === null && isWarningTone(tone)) evictId = candId;
        if (!isWarningTone(toast.tone)) {
          evictId = candId;
          break;
        }
      }
      if (evictId === null) return { action: 'ignored', toast: null, evictedIds: [] };
      this.toasts.delete(evictId);
      evictedIds.push(evictId);
    }
    const record: ToastRecord = { id, key, matchId, tone, message: input.message, deadlineMs: toastDeadlineMs(tone) };
    this.toasts.set(id, record);
    return { action: previous ? 'replaced' : 'added', toast: record, evictedIds };
  }
}

/** Formats user-facing copy for match-recovery phases without DOM dependencies. */
export function formatMatchRecoveryMessage(phase: MatchRecoveryPhase, isHost: boolean): string {
  if (phase === 'recovering') return 'Getting everyone back in sync. Please wait.';
  if (phase === 'resumed') return 'Everyone is back in sync. Play has resumed.';
  return isHost
    ? 'Couldn’t get everyone back in sync. Open More options and choose End Game to start over.'
    : 'Couldn’t get everyone back in sync. Ask the host to end the game and start a new one.';
}

/** Formats Info HUD sections (`#info-header`, `#info-stats`, `#info-peers`). */
export function formatInfoHud(input: InfoHudInput | null): InfoHudView {
  if (!input) return { header: '', stats: 'FPS: -- | Ping: --', peersLines: [] };
  const modeLabel =
    input.mode === 'classic' || input.mode === 'lockstep'
      ? 'Classic'
      : input.mode === 'streaming'
        ? 'Streaming'
        : 'Rollback';
  const header = input.inputType
    ? `${input.roomId} | ${modeLabel} | ${input.inputType}`
    : `${input.roomId} | ${modeLabel}`;
  const hasExtended =
    input.inputType !== undefined ||
    input.playerCount !== undefined ||
    input.predictions !== undefined ||
    input.resyncCount !== undefined ||
    input.resyncEnabled !== undefined ||
    input.pingMs !== undefined ||
    input.codec !== undefined ||
    input.resolution !== undefined ||
    input.bitrateMbps !== undefined ||
    input.jitterMs !== undefined ||
    input.lossPct !== undefined;
  if (!hasExtended) {
    const peersLines: string[] = [];
    for (const peer of input.peers)
      peersLines.push(`P${peer.slot + 1}: ${peer.rttMs === null ? '--' : `${peer.rttMs}ms`}`);
    return {
      header,
      stats: `FPS: ${input.fps ?? '--'} | Frame: ${input.frame ?? '--'} | Delay: ${input.delay}f | Rollbacks: ${input.rollbacks ?? '--'}`,
      peersLines,
    };
  }
  const peerRtts = input.peers.map((p) => p.rttMs).filter((v): v is number => v !== null);
  const pingVal = input.pingMs !== undefined ? input.pingMs : peerRtts.length > 0 ? Math.max(...peerRtts) : null;
  const pingStr = pingVal === null ? '--' : `${Math.round(pingVal)}ms`;
  const players = input.playerCount ?? (input.peers.length > 0 ? input.peers.length + 1 : 1);
  const fpsStr = input.fps ?? '--';
  const frameStr = input.frame ?? '--';
  if (modeLabel === 'Streaming') {
    const bw = input.bitrateMbps != null ? `${input.bitrateMbps.toFixed(1)}Mbps` : '--';
    const jit = input.jitterMs != null ? `${Math.round(input.jitterMs)}ms` : '--';
    const loss = input.lossPct != null ? `${input.lossPct.toFixed(1)}%` : '--';
    return {
      header,
      stats: `FPS: ${fpsStr} | Ping: ${pingStr} | Codec: ${input.codec ?? '--'} | Res: ${input.resolution ?? '--'} | Players: ${players}`,
      peersLines: [`BW: ${bw}`, `Jitter: ${jit}`, `Loss: ${loss}`],
    };
  }
  const peersLines = input.peers.map((p) => `P${p.slot + 1}: ${p.rttMs === null ? '--' : `${p.rttMs}ms`}`);
  if (modeLabel === 'Classic') {
    return {
      header,
      stats: `FPS: ${fpsStr} | Ping: ${pingStr} | Frame: ${frameStr} | Delay: ${input.delay}f | Players: ${players}`,
      peersLines,
    };
  }
  const resyncSuffix =
    input.resyncEnabled !== false && input.resyncCount != null ? ` | Resyncs: ${input.resyncCount}` : '';
  return {
    header,
    stats: `FPS: ${fpsStr} | Ping: ${pingStr} | Frame: ${frameStr} | Delay: ${input.delay}f (feels 0f) | Players: ${players} | Rollback: ${input.rollbacks ?? '--'}/${input.predictions ?? '--'}${resyncSuffix}`,
    peersLines,
  };
}
