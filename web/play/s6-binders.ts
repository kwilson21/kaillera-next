import type { RoomView } from '../../shared/protocol/room-schemas.ts';
import type { SfuProviderKind } from '../transport/sfu-adapter.ts';
import {
  createDialogsBinder,
  type DialogsBinderHandle,
  type HostLeaveChoice,
  type HostReturnChoice,
  type TrainingConsentChoice,
} from './dialogs-binder.ts';
import { tryBuildInviteUrl } from './invite-url.ts';
import type { NoticesBinderHandle } from './notices-binder.ts';
import type { InfoHudInput, InfoHudPeer, InfoHudStats } from './notices-model.ts';
import type { ShellBinder } from './shell-binder.ts';
import type { ShellDialog, ShellRole } from './shell-machine.ts';

export interface Slice6BindersOptions {
  readonly doc: Document;
  readonly notices: Pick<NoticesBinderHandle, 'placeNoticeLayer' | 'setMatchId' | 'updateInfoHud' | 'showErrorCard'>;
  readonly getShellBinder: () => Pick<ShellBinder, 'getState' | 'dispatch'> | null;
  readonly localPid?: string | null | undefined;
  readonly getLocalPid?: (() => string | null) | undefined;
  readonly origin?: string | undefined;
  readonly roomCode?: string | undefined;
  readonly sfuProvider?: SfuProviderKind | undefined;
  readonly getPeerRttMs?: ((slot: number) => number | null) | undefined;
  readonly onLeaveRoom?: (() => void) | undefined;
  readonly onHostLeaveChoice?: ((choice: HostLeaveChoice) => void) | undefined;
  readonly onHostReturnChoice?: ((choice: HostReturnChoice) => void) | undefined;
  readonly onTrainingConsentChoice?: ((choice: TrainingConsentChoice) => void) | undefined;
}

export interface Slice6BindersHandle {
  readonly dialogs: DialogsBinderHandle;
  syncDialog(dialog: ShellDialog): void;
  syncRoomMeta(view: RoomView): void;
  syncStats(stats: InfoHudStats): void;
  showFatalError(message: string): void;
  dispose(): void;
}

/** Pure projection from authoritative `RoomView` metadata and optional live stats into `InfoHudInput`. */
export function buildInfoHudInput(
  view: RoomView,
  role: ShellRole,
  localPid: string | null,
  getPeerRttMs?: (slot: number) => number | null,
  stats?: InfoHudStats | null,
): InfoHudInput {
  const peers: InfoHudPeer[] = [];
  for (const seat of view.seats) {
    if (seat.pid === null || !seat.connected) continue;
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
  let lastStats: InfoHudStats | null = null;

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

  const onFullscreenChange = (): void => {
    if (!disposed) opts.notices.placeNoticeLayer();
  };
  if (typeof doc.addEventListener === 'function') {
    doc.addEventListener('fullscreenchange', onFullscreenChange);
  }

  const syncDialog = (dialog: ShellDialog): void => {
    if (disposed || syncingDialog) return;
    syncingDialog = true;
    try {
      dialogs.syncFromShell(dialog);
    } finally {
      syncingDialog = false;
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
    opts.notices.updateInfoHud(buildInfoHudInput(view, role, localPid, opts.getPeerRttMs, stats));
  };

  const syncRoomMeta = (view: RoomView): void => {
    if (disposed) return;
    const matchId = `${view.roomId}-${view.attemptId}`;
    if (matchId !== lastMatchId || view.state !== 'playing') {
      lastStats = null;
    }
    lastMatchId = matchId;
    lastView = view;
    opts.notices.setMatchId(matchId);
    renderInfoHud(view, lastStats);
  };

  const syncStats = (stats: InfoHudStats): void => {
    if (disposed || (lastView !== null && lastView.state !== 'playing')) return;
    lastStats = stats;
    if (lastView) renderInfoHud(lastView, lastStats);
  };

  const showFatalError = (message: string): void => {
    if (disposed) return;
    opts.getShellBinder()?.dispatch({ type: 'FATAL_ERROR' });
    const joinUrl = tryBuildInviteUrl({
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
    syncRoomMeta,
    syncStats,
    showFatalError,
    dispose(): void {
      if (disposed) return;
      disposed = true;
      if (typeof doc.removeEventListener === 'function') {
        doc.removeEventListener('fullscreenchange', onFullscreenChange);
      }
      dialogs.dispose();
    },
  };
}
