import type { ControlMessage } from '../../shared/protocol/control-schemas.ts';
import type { RoomView } from '../../shared/protocol/room-schemas.ts';
import type { TransferEvent } from '../transport/control-transfer-manager.ts';
import type { RoomTransportCoordinator } from '../transport/room-transport-coordinator.ts';
import { bindRomSharingDom, type RomSharingBinderHandle, type RomSharingUiState } from './rom-sharing-binder.ts';
import {
  formatRomTransferId,
  IDLE,
  type HostShareableRom,
  type RomOfferMeta,
  RomTransferCoordinator,
  type RomTransferCoordinatorOptions,
} from './rom-transfer.ts';
import { startShellWait } from './shell-waits.ts';

export type RomSharingTransfersPort = RomTransferCoordinatorOptions['transfers'] & {
  readonly onEvent?: ((listener: (event: TransferEvent) => void) => () => void) | undefined;
};

export type RomSharingControlPort = Pick<RoomTransportCoordinator, 'sendControl' | 'onControl'> & {
  readonly isConnected?: (() => boolean) | undefined;
};

export interface RomSharingSessionOptions {
  readonly doc: Document;
  readonly transfers?: RomSharingTransfersPort | undefined;
  readonly controlPort?: RomSharingControlPort | undefined;
  readonly getSlot?: (() => number) | undefined;
  readonly hasOwnRom?: (() => boolean) | undefined;
  readonly scheduleRetry?: ((onReady: () => void, delayMs: number) => () => void) | undefined;
  readonly onRomReceived?: RomTransferCoordinatorOptions['onRomReceived'];
  readonly onSharingToggle?: ((enabled: boolean) => void) | undefined;
  readonly onRomAccept?: (() => void) | undefined;
  readonly onRomCancel?: (() => void) | undefined;
  readonly onRomRetry?: (() => void) | undefined;
}

export interface RomSharingSessionHandle {
  readonly romSharing: RomSharingBinderHandle;
  readonly romCoordinator: RomTransferCoordinator | null;
  setHostRom(rom: HostShareableRom | null): void;
  syncRoomView(view: RoomView): void;
  handleReconnect(): void;
  onTransportConnected(): void;
  render(state: RomSharingUiState): void;
  dispose(): void;
}

/**
 * Connects `RomTransferCoordinator`, `ControlTransferManager.onEvent`, `rom-offer`/`rom-request`
 * control messages, and `bindRomSharingDom` for end-to-end in-room ROM sharing.
 */
export function mountRomSharingSession(opts: RomSharingSessionOptions): RomSharingSessionHandle {
  let disposed = false;
  let latestView: RoomView | null = null;
  let hostRom: HostShareableRom | null = null;
  let hostSharingEnabled = false;
  let latestOffer: RomOfferMeta | null = null;
  let lastAnnouncedKey = '';
  let stalledForUser = false;
  let cancelBackoff: (() => void) | null = null;
  let lastSeatConnected: boolean | null = null;
  const detach: Array<() => void> = [];

  const clearBackoff = (): void => {
    cancelBackoff?.();
    cancelBackoff = null;
  };

  const resolveHostSlot = (view: RoomView | null): number => {
    if (!view) return -1;
    if (view.matchHostSlot !== null && view.matchHostSlot >= 0) return view.matchHostSlot;
    if (view.roomOwnerId !== null) {
      const ownerSeat = view.seats.find((s) => s.pid === view.roomOwnerId);
      if (ownerSeat) return ownerSeat.slot;
    }
    return -1;
  };

  const isHostForView = (view: RoomView | null): boolean => {
    const slot = opts.getSlot?.() ?? -1;
    return slot >= 0 && slot === resolveHostSlot(view);
  };

  let romCoordinator: RomTransferCoordinator | null = null;
  const syncRomUi = (): void => {
    if (disposed || !latestView) return;
    const slot = opts.getSlot?.() ?? -1;
    const isHost = isHostForView(latestView);
    const isStreaming = latestView.mode === 'streaming';
    romSharing.render({
      isHost,
      isSpectator: slot < 0,
      hasMatchingRom: opts.hasOwnRom?.() ?? false,
      hostHasRom: Boolean(latestView.romSha256 || (isHost && hostRom)),
      sharingEnabled: isStreaming ? false : isHost ? (romCoordinator?.isSharingEnabled() ?? false) : hostSharingEnabled,
      isStreaming,
      receiver: romCoordinator?.getReceiverState() ?? IDLE,
      stalledForUser,
    });
  };

  const scheduleBackoffRetry = (retries: number): void => {
    clearBackoff();
    const delayMs = Math.min(4_000, 1_000 * 2 ** Math.max(0, retries - 1));
    const onReady = (): void => {
      cancelBackoff = null;
      if (disposed || !romCoordinator) return;
      const step = romCoordinator.applyReceiverEvent({ kind: 'backoff-elapsed' });
      if (step.next === 'ask' && latestOffer && romCoordinator.getActiveTransferId()) {
        sendRomRequest(latestOffer);
      }
      syncRomUi();
    };
    if (opts.scheduleRetry) {
      cancelBackoff = opts.scheduleRetry(onReady, delayMs);
    } else {
      const wait = startShellWait('transfer-stall', () => onReady(), delayMs);
      cancelBackoff = wait.cancel;
    }
  };

  romCoordinator = opts.transfers
    ? new RomTransferCoordinator({
        transfers: opts.transfers,
        onReceiverStep: (step) => {
          stalledForUser = step.next === 'stalled';
          if (step.next === 'ask-after-pause' && latestOffer && romCoordinator?.getActiveTransferId()) {
            scheduleBackoffRetry(step.state.retries);
          } else if (step.next === 'finished' || step.next === 'abandoned' || step.next === 'stop') {
            clearBackoff();
          }
          syncRomUi();
        },
        onRomReceived: opts.onRomReceived,
      })
    : null;

  const sendRomOffer = (enabled: boolean, force = false): void => {
    if (disposed || !opts.controlPort || !latestView || !isHostForView(latestView)) return;
    const sha = enabled ? (hostRom?.sha256 ?? null) : null;
    const size = enabled && hostRom ? hostRom.bytes.byteLength : 0;
    const peers = latestView.seats.filter((s) => s.pid && s.connected).length;
    const sfuCount = latestView.sfuPeers?.length ?? 0;
    if (!(opts.controlPort.isConnected?.() ?? true) || peers <= 1) return;
    const key = `${latestView.attemptId}:${enabled}:${sha ?? ''}:${size}:${peers}:${sfuCount}`;
    if (!force && key === lastAnnouncedKey) return;
    lastAnnouncedKey = key;
    const base = {
      type: 'rom-offer' as const,
      attemptId: latestView.attemptId,
      sharingEnabled: enabled,
      romSha256: sha,
      size,
    };
    opts.controlPort.sendControl(hostRom?.name ? { ...base, name: hostRom.name.slice(0, 128) } : base);
  };

  const sendRomRequest = (offer: RomOfferMeta): void => {
    if (disposed || !opts.controlPort || !romCoordinator) return;
    const offset =
      opts.transfers?.getNextExpectedOffset(offer.transferId) ?? romCoordinator.getReceiverState().received;
    opts.controlPort.sendControl(
      {
        type: 'rom-request',
        attemptId: offer.attemptId ?? latestView?.attemptId ?? 0,
        transferId: offer.transferId,
        romSha256: offer.sha256,
        offset,
      },
      offer.senderSlot,
    );
  };

  const handleControlMessage = (fromSlot: number, msg: ControlMessage): void => {
    if (disposed) return;
    if (msg.type === 'rom-offer') {
      if (
        !latestView ||
        isHostForView(latestView) ||
        fromSlot !== resolveHostSlot(latestView) ||
        msg.attemptId !== latestView.attemptId
      ) {
        return;
      }
      hostSharingEnabled = msg.sharingEnabled;
      const slot = opts.getSlot?.() ?? -1;
      if (msg.sharingEnabled && msg.romSha256 && msg.size > 0 && slot >= 0) {
        const offer: RomOfferMeta = {
          transferId: formatRomTransferId(msg.attemptId, slot, msg.romSha256),
          senderSlot: fromSlot,
          size: msg.size,
          sha256: msg.romSha256,
          name: msg.name,
          attemptId: msg.attemptId,
        };
        latestOffer = offer;
        if (romCoordinator?.getReceiverState().phase === 'paused') {
          romCoordinator.setSharingEnabled(true);
          if (romCoordinator.getActiveTransferId()) sendRomRequest(offer);
        }
      } else {
        latestOffer = null;
        if (!msg.sharingEnabled) romCoordinator?.setSharingEnabled(false);
      }
      syncRomUi();
      return;
    }
    if (msg.type === 'rom-request') {
      if (
        !latestView ||
        !isHostForView(latestView) ||
        !romCoordinator?.isSharingEnabled() ||
        !hostRom ||
        hostRom.sha256 !== msg.romSha256 ||
        msg.attemptId !== latestView.attemptId ||
        msg.offset < 0 ||
        msg.offset > hostRom.bytes.byteLength ||
        msg.transferId !== formatRomTransferId(msg.attemptId, fromSlot, msg.romSha256)
      ) {
        return;
      }
      void romCoordinator
        .resumeOrShareRomToSlot({
          transferId: msg.transferId,
          recipientSlot: fromSlot,
          offset: msg.offset,
          attemptId: msg.attemptId,
        })
        .catch(() => undefined);
    }
  };

  if (opts.transfers?.onEvent && romCoordinator) {
    const coord = romCoordinator;
    detach.push(opts.transfers.onEvent((ev) => coord.handleTransferEvent(ev)));
  }
  if (opts.controlPort) {
    detach.push(opts.controlPort.onControl((fromSlot, msg) => handleControlMessage(fromSlot, msg)));
  }

  const romSharing = bindRomSharingDom({
    doc: opts.doc,
    onSharingToggle: (enabled) => {
      const effective = latestView?.mode === 'streaming' ? false : enabled;
      romCoordinator?.setSharingEnabled(effective);
      sendRomOffer(effective, true);
      opts.onSharingToggle?.(effective);
      syncRomUi();
    },
    onAccept: () => {
      stalledForUser = false;
      clearBackoff();
      if (latestOffer && romCoordinator) {
        const step = romCoordinator.acceptOffer(latestOffer);
        if (step.next !== 'abandoned') sendRomRequest(latestOffer);
      }
      opts.onRomAccept?.();
      syncRomUi();
    },
    onCancel: () => {
      stalledForUser = false;
      clearBackoff();
      romCoordinator?.cancel();
      opts.onRomCancel?.();
      syncRomUi();
    },
    onRetry: () => {
      stalledForUser = false;
      clearBackoff();
      romCoordinator?.retry();
      if (latestOffer && romCoordinator?.getActiveTransferId()) sendRomRequest(latestOffer);
      opts.onRomRetry?.();
      syncRomUi();
    },
  });

  const handleReconnect = (): void => {
    if (disposed || !romCoordinator) return;
    const rec = romCoordinator.handleReconnect(isHostForView(latestView), opts.hasOwnRom?.() ?? false);
    if (rec.step?.next === 'ask' && latestOffer) {
      stalledForUser = false;
      clearBackoff();
      sendRomRequest(latestOffer);
    }
    syncRomUi();
  };

  return {
    romSharing,
    romCoordinator,
    setHostRom(rom: HostShareableRom | null): void {
      if (disposed) return;
      hostRom = rom;
      romCoordinator?.setHostRom(rom);
      if (romCoordinator?.isSharingEnabled()) sendRomOffer(true, true);
      syncRomUi();
    },
    syncRoomView(view: RoomView): void {
      if (disposed) return;
      const attemptChanged = latestView !== null && view.attemptId !== latestView.attemptId;
      latestView = view;
      if (attemptChanged) {
        latestOffer = null;
        hostSharingEnabled = false;
        stalledForUser = false;
        lastAnnouncedKey = '';
        clearBackoff();
      }
      const slot = opts.getSlot?.() ?? -1;
      const seatConnected = slot >= 0 ? Boolean(view.seats[slot]?.connected) : null;
      const reconnectedSeat = lastSeatConnected === false && seatConnected === true;
      lastSeatConnected = seatConnected;
      romCoordinator?.syncRoomView(view);
      if (view.mode === 'streaming') {
        hostSharingEnabled = false;
        if (romCoordinator?.isSharingEnabled()) {
          romCoordinator.setSharingEnabled(false);
          if (isHostForView(view)) sendRomOffer(false, true);
        }
      } else if (isHostForView(view) && romCoordinator?.isSharingEnabled()) {
        sendRomOffer(true);
      }
      if (reconnectedSeat && !attemptChanged) handleReconnect();
      else syncRomUi();
    },
    handleReconnect,
    onTransportConnected(): void {
      if (disposed) return;
      lastAnnouncedKey = '';
      if (latestView && isHostForView(latestView) && romCoordinator?.isSharingEnabled()) {
        sendRomOffer(true, true);
      }
    },
    render(state: RomSharingUiState): void {
      if (!disposed) romSharing.render(state);
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      stalledForUser = false;
      clearBackoff();
      for (const off of detach.splice(0)) off();
      romSharing.dispose();
    },
  };
}
