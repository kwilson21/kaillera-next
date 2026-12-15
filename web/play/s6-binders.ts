import type { RoomView } from '../../shared/protocol/room-schemas.ts';
import type { SfuProviderKind, StreamingHudStats } from '../transport/sfu-adapter.ts';
import {
  createDialogsBinder,
  type DialogsBinderHandle,
  type HostLeaveChoice,
  type HostReturnChoice,
  type TrainingConsentChoice,
} from './dialogs-binder.ts';
import { tryBuildInviteUrl } from './invite-url.ts';
import type { NoticesBinderHandle } from './notices-binder.ts';
import type { InfoHudInput, InfoHudInputType, InfoHudPeer, InfoHudStats } from './notices-model.ts';
import { PLAY_IDS } from './play-ids.ts';
import { diffMatchStateToast, diffRoomLifecycleToasts } from './play-lifecycle-toasts.ts';
import type { ShellBinder } from './shell-binder.ts';
import type { ShellDialog, ShellRole } from './shell-machine.ts';

export interface Slice6BindersOptions {
  readonly doc: Document;
  readonly notices: Pick<NoticesBinderHandle, 'placeNoticeLayer' | 'setMatchId' | 'updateInfoHud' | 'showErrorCard'> &
    Partial<Pick<NoticesBinderHandle, 'showToast'>>;
  readonly getShellBinder: () => Pick<ShellBinder, 'getState' | 'dispatch'> | null;
  readonly localPid?: string | null | undefined;
  readonly getLocalPid?: (() => string | null) | undefined;
  readonly origin?: string | undefined;
  readonly roomCode?: string | undefined;
  readonly sfuProvider?: SfuProviderKind | undefined;
  readonly getPeerRttMs?: ((slot: number) => number | null) | undefined;
  readonly getInputType?: (() => InfoHudInputType) | undefined;
  readonly getResyncCount?: (() => number) | undefined;
  readonly getResyncEnabled?: (() => boolean) | undefined;
  readonly getStreamStats?: (() => Promise<StreamingHudStats | null>) | undefined;
  readonly onLeaveRoom?: (() => void) | undefined;
  readonly onHostLeaveChoice?: ((choice: HostLeaveChoice) => void) | undefined;
  readonly onHostReturnChoice?: ((choice: HostReturnChoice) => void) | undefined;
  readonly onTrainingConsentChoice?: ((choice: TrainingConsentChoice) => void) | undefined;
}

export interface Slice6BindersHandle {
  readonly dialogs: DialogsBinderHandle;
  syncDialog(dialog: ShellDialog): void;
  syncOverlay(): void;
  syncRoomMeta(view: RoomView): void;
  syncStats(stats: InfoHudStats): void;
  showFatalError(message: string, opts?: { readonly hideJoinLink?: boolean }): void;
  dispose(): void;
}

/** Pure projection from authoritative `RoomView` metadata and optional live stats into `InfoHudInput`. */
export function buildInfoHudInput(
  view: RoomView,
  role: ShellRole,
  localPid: string | null,
  getPeerRttMs?: (slot: number) => number | null,
  stats?: InfoHudStats | null,
  extra?: {
    readonly inputType?: InfoHudInputType | undefined;
    readonly resyncEnabled?: boolean | undefined;
  },
): InfoHudInput {
  const peers: InfoHudPeer[] = [];
  let playerCount = 0;
  for (const seat of view.seats) {
    if (seat.pid === null || !seat.connected) continue;
    playerCount += 1;
    if (role !== 'spectator' && localPid !== null && seat.pid === localPid) continue;
    peers.push({ slot: seat.slot, rttMs: getPeerRttMs ? getPeerRttMs(seat.slot) : null });
  }
  return {
    roomId: view.roomId,
    mode: view.mode,
    delay: view.delay,
    fps: stats?.fps ?? null,
    frame: stats?.frame ?? null,
    rollbacks: stats?.rollbacks ?? null,
    predictions: stats?.predictions,
    resyncCount: stats?.resyncCount,
    codec: stats?.codec,
    resolution: stats?.resolution,
    bitrateMbps: stats?.bitrateMbps,
    jitterMs: stats?.jitterMs,
    lossPct: stats?.lossPct,
    pingMs: stats?.pingMs,
    inputType: extra?.inputType,
    playerCount,
    resyncEnabled: extra?.resyncEnabled,
    peers,
  };
}

/** Unites Slice 6 native `<dialog>`, fullscreen notice-layer docking, and Info HUD / match-ID binders. */
export function mountSlice6Binders(opts: Slice6BindersOptions): Slice6BindersHandle {
  const { doc } = opts;
  let disposed = false;
  let syncingDialog = false;
  let lastMatchId: string | null = null;
  let lastView: RoomView | null = null;
  let prevRoomView: RoomView | null = null;
  let lastStats: InfoHudStats | null = null;
  let lastStreamStats: StreamingHudStats | null = null;
  let streamPollTimer: ReturnType<typeof globalThis.setInterval> | null = null;
  let streamPollGen = 0;

  const dialogs = createDialogsBinder({
    doc,
    onCloseDialog: () => {
      if (disposed || syncingDialog) return;
      const sb = opts.getShellBinder();
      if (sb && sb.getState().activeDialog !== 'none') {
        sb.dispatch({ type: 'CLOSE_DIALOG' });
      }
    },
    onHostLeaveChoice: (choice) => {
      opts.onHostLeaveChoice?.(choice);
      if (choice === 'leave') opts.onLeaveRoom?.();
    },
    onHostReturnChoice: (choice) => {
      opts.onHostReturnChoice?.(choice);
    },
    onTrainingConsentChoice: (choice) => {
      opts.onTrainingConsentChoice?.(choice);
    },
  });

  const syncDialog = (dialog: ShellDialog): void => {
    if (disposed || syncingDialog) return;
    syncingDialog = true;
    try {
      dialogs.syncFromShell(dialog);
    } finally {
      syncingDialog = false;
    }
  };

  const isInfoOpen = (): boolean => {
    const el = doc.getElementById(PLAY_IDS.infoOverlay);
    return Boolean(el && !el.hidden);
  };

  const stopStreamPoll = (): void => {
    streamPollGen += 1;
    if (streamPollTimer !== null) {
      globalThis.clearInterval(streamPollTimer);
      streamPollTimer = null;
    }
  };

  const renderInfoHud = (view: RoomView, stats: InfoHudStats | null): void => {
    const sb = opts.getShellBinder();
    const localPid = opts.getLocalPid ? opts.getLocalPid() : (opts.localPid ?? null);
    const role: ShellRole = sb
      ? sb.getState().role
      : view.roomOwnerId === localPid
        ? 'host'
        : view.seats.some((s) => s.pid === localPid)
          ? 'guest'
          : 'spectator';
    const mergedStats: InfoHudStats | null =
      stats || lastStreamStats || opts.getResyncCount
        ? {
            fps: stats?.fps ?? null,
            frame: stats?.frame ?? null,
            rollbacks: stats?.rollbacks ?? null,
            predictions: stats?.predictions,
            resyncCount: opts.getResyncCount?.(),
            codec: stats?.codec ?? lastStreamStats?.codec,
            resolution: stats?.resolution ?? lastStreamStats?.resolution,
            bitrateMbps: stats?.bitrateMbps ?? lastStreamStats?.bitrateMbps,
            jitterMs: stats?.jitterMs ?? lastStreamStats?.jitterMs,
            lossPct: stats?.lossPct ?? lastStreamStats?.lossPct,
            pingMs: stats?.pingMs ?? lastStreamStats?.rttMs,
          }
        : null;
    const resyncEl = doc.getElementById(PLAY_IDS.optResync);
    const defaultResyncEnabled = !(
      typeof HTMLSelectElement !== 'undefined' &&
      resyncEl instanceof HTMLSelectElement &&
      resyncEl.value === 'off'
    );
    opts.notices.updateInfoHud(
      buildInfoHudInput(view, role, localPid, opts.getPeerRttMs, mergedStats, {
        inputType: opts.getInputType?.(),
        resyncEnabled: opts.getResyncEnabled ? opts.getResyncEnabled() : defaultResyncEnabled,
      }),
    );
  };

  const pollStreamStats = (): void => {
    if (
      disposed ||
      !opts.getStreamStats ||
      !lastView ||
      lastView.state !== 'playing' ||
      lastView.mode !== 'streaming' ||
      !isInfoOpen()
    ) {
      stopStreamPoll();
      return;
    }
    const gen = streamPollGen;
    void opts
      .getStreamStats()
      .then((s) => {
        if (disposed || gen !== streamPollGen || !lastView || lastView.state !== 'playing' || !isInfoOpen()) return;
        if (s) {
          lastStreamStats = s;
          renderInfoHud(lastView, lastStats);
        }
      })
      .catch(() => {});
  };

  const syncOverlay = (): void => {
    if (
      disposed ||
      !opts.getStreamStats ||
      !lastView ||
      lastView.state !== 'playing' ||
      lastView.mode !== 'streaming' ||
      !isInfoOpen()
    ) {
      stopStreamPoll();
      return;
    }
    if (streamPollTimer === null) {
      pollStreamStats();
      streamPollTimer = globalThis.setInterval(pollStreamStats, 1_000);
      if (typeof streamPollTimer === 'object' && streamPollTimer && 'unref' in streamPollTimer)
        streamPollTimer.unref?.();
    }
  };

  const syncRoomMeta = (view: RoomView): void => {
    if (disposed) return;
    const matchId = `${view.roomId}-${view.attemptId}`;
    if (matchId !== lastMatchId || view.state !== 'playing') {
      lastStats = null;
      lastStreamStats = null;
    }
    lastMatchId = matchId;
    lastView = view;
    opts.notices.setMatchId(matchId);
    const localPid = opts.getLocalPid ? opts.getLocalPid() : (opts.localPid ?? null);
    for (const msg of diffRoomLifecycleToasts(prevRoomView, view, localPid)) {
      opts.notices.showToast?.(msg, 'info', `roster:${msg}`);
    }
    const matchMsg = diffMatchStateToast(prevRoomView, view);
    if (matchMsg) opts.notices.showToast?.(matchMsg, 'info', 'match-state');
    prevRoomView = view;
    syncOverlay();
    renderInfoHud(view, lastStats);
  };

  const syncStats = (stats: InfoHudStats): void => {
    if (disposed || (lastView !== null && lastView.state !== 'playing')) return;
    lastStats = stats;
    syncOverlay();
    if (lastView) renderInfoHud(lastView, lastStats);
  };

  const showFatalError = (message: string, fatalOpts?: { readonly hideJoinLink?: boolean }): void => {
    if (disposed) return;
    opts.getShellBinder()?.dispatch({ type: 'FATAL_ERROR' });
    const joinUrl = fatalOpts?.hideJoinLink
      ? null
      : tryBuildInviteUrl({
          origin: opts.origin,
          roomCode: opts.roomCode,
          spectate: false,
          sfuProvider: opts.sfuProvider,
        });
    opts.notices.showErrorCard(message, joinUrl);
  };

  return {
    dialogs,
    syncDialog,
    syncOverlay,
    syncRoomMeta,
    syncStats,
    showFatalError,
    dispose(): void {
      if (disposed) return;
      disposed = true;
      prevRoomView = null;
      stopStreamPoll();
      dialogs.dispose();
    },
  };
}
