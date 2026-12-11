import type { RoomView } from '../../shared/protocol/room-schemas.ts';
import type { ControlTransferManager, TransferEvent } from '../transport/control-transfer-manager.ts';
import type { SenderProgress } from '../transport/resumable-transfer.ts';
import {
  afterChannelClosed,
  afterResumeTimedOut,
  chunkVerdict,
  headerVerdict,
  MAX_RETRIES,
  type RetryVerdict,
} from './rom-transfer-step.ts';

/** Largest ROM a guest accepts from a host (128 MiB). */
export const ROM_MAX_SIZE = 128 * 1024 * 1024;

export type RomTransferState = 'idle' | 'receiving' | 'paused' | 'resuming' | 'complete';

export interface RomHeader {
  readonly size: number;
  readonly hash: string | undefined;
  readonly name?: string | undefined;
}

export interface Receiver {
  readonly phase: RomTransferState;
  readonly retries: number;
  readonly received: number;
  readonly header: RomHeader | null;
}

export const IDLE: Receiver = { phase: 'idle', retries: 0, received: 0, header: null };

export type ReceiverEvent =
  | { readonly kind: 'accept' }
  | { readonly kind: 'game-started' }
  | { readonly kind: 'sharing-off' }
  | { readonly kind: 'sharing-on' }
  | { readonly kind: 'retry' }
  | { readonly kind: 'reconnected' }
  | { readonly kind: 'reset' }
  | { readonly kind: 'channel' }
  | {
      readonly kind: 'header';
      readonly size: number;
      readonly hash: string | undefined;
      readonly name?: string | undefined;
    }
  | { readonly kind: 'chunk'; readonly bytes: number }
  | { readonly kind: 'complete' }
  | { readonly kind: 'closed' }
  | { readonly kind: 'backoff-elapsed' }
  | { readonly kind: 'resume-timed-out' };

export type ReceiverNext = 'none' | 'ask' | 'ask-after-pause' | 'stop' | 'stalled' | 'abandoned' | 'finished';

export type AbandonedFor = 'tooLarge' | 'overHeader' | 'sizeMismatch';

export type ReceiverStep =
  | { readonly state: Receiver; readonly next: Exclude<ReceiverNext, 'abandoned'> }
  | { readonly state: Receiver; readonly next: 'abandoned'; readonly reason: AbandonedFor };

const stay = (state: Receiver): ReceiverStep => ({ state, next: 'none' });

const nextFor = (verdict: RetryVerdict): Exclude<ReceiverNext, 'abandoned'> =>
  verdict === 'retry' ? 'ask-after-pause' : 'stalled';

const onHeader = (state: Receiver, size: number, hash: string | undefined, name: string | undefined): ReceiverStep => {
  const sameFile = state.header !== null && state.header.hash === hash && state.header.size === size;
  const verdict = headerVerdict(size, ROM_MAX_SIZE, state.header !== null, sameFile);
  if (verdict === 'tooLarge') return { state: IDLE, next: 'abandoned', reason: 'tooLarge' };
  const header: RomHeader = { size, hash, name };
  return stay(verdict === 'restart' ? { ...state, received: 0, header } : { ...state, header });
};

/** Pure ROM receiver transition function matching `specs/rom_transfer.qnt`. */
export const receiverStep = (state: Receiver, event: ReceiverEvent): ReceiverStep => {
  switch (event.kind) {
    case 'accept':
      return { state: { ...IDLE, phase: 'resuming' }, next: 'ask' };
    case 'game-started':
      return stay(state.phase === 'idle' ? { ...state, phase: 'resuming' } : state);
    case 'sharing-off':
      return state.phase === 'receiving' || state.phase === 'resuming' || state.phase === 'paused'
        ? { state: { ...state, phase: 'paused' }, next: 'stop' }
        : stay(state);
    case 'sharing-on':
      return state.phase === 'paused' || state.phase === 'idle'
        ? { state: { ...state, phase: 'resuming' }, next: 'ask' }
        : stay(state);
    case 'retry':
      return state.phase === 'paused' || state.phase === 'idle'
        ? { state: { ...state, phase: 'resuming', retries: 0 }, next: 'ask' }
        : stay(state);
    case 'reconnected':
      return { state: { ...state, phase: 'resuming', retries: 0 }, next: 'ask' };
    case 'reset':
      return stay(IDLE);
    case 'channel':
      return stay(
        state.phase === 'resuming' || state.phase === 'paused'
          ? { ...state, phase: 'receiving' }
          : { ...IDLE, phase: 'receiving' },
      );
    case 'header':
      return onHeader(state, event.size, event.hash, event.name);
    case 'chunk': {
      const verdict = chunkVerdict(state.received, event.bytes, state.header?.size ?? -1, ROM_MAX_SIZE);
      return verdict === 'accept'
        ? stay({ ...state, received: state.received + event.bytes })
        : { state: IDLE, next: 'abandoned', reason: verdict };
    }
    case 'complete':
      return state.header !== null && state.header.size !== state.received
        ? { state: IDLE, next: 'abandoned', reason: 'sizeMismatch' }
        : { state: { ...state, phase: 'complete' }, next: 'finished' };
    case 'closed': {
      if (state.phase !== 'receiving') return stay(state);
      const retries = state.retries + 1;
      return {
        state: { ...state, phase: 'paused', retries },
        next: nextFor(afterChannelClosed(retries)),
      };
    }
    case 'backoff-elapsed':
      return state.phase === 'paused' ? { state: { ...state, phase: 'resuming' }, next: 'ask' } : stay(state);
    case 'resume-timed-out': {
      if (state.phase !== 'resuming') return stay(state);
      const retries = state.retries + 1;
      return { state: { ...state, phase: 'paused', retries }, next: nextFor(afterResumeTimedOut(retries)) };
    }
  }
};

export const pausedText = (state: Receiver, sharing: boolean): string => {
  if (sharing && state.retries <= MAX_RETRIES) {
    return `ROM transfer interrupted — retrying (${state.retries}/${MAX_RETRIES})`;
  }
  if (state.header !== null && state.header.size > 0) {
    return `ROM transfer paused — ${Math.round((state.received / state.header.size) * 100)}% received`;
  }
  return 'ROM transfer failed';
};

export interface RomProgressView {
  readonly percent: number;
  readonly text: string;
}

export const romProgress = (received: number, total: number): RomProgressView => {
  const percent = total > 0 ? Math.min(100, Math.max(0, Math.round((received / total) * 100))) : 0;
  const megabytes = (bytes: number): string => (bytes / (1024 * 1024)).toFixed(1);
  return {
    percent,
    text: `Receiving ROM... ${percent}% (${megabytes(received)} / ${megabytes(total)} MB)`,
  };
};

export interface RomResumeInput {
  readonly isHost: boolean;
  readonly sharingDecision: 'accepted' | null;
  readonly hasRom: boolean;
  readonly transferState: RomTransferState;
  readonly askingOverEngine: boolean;
}

export const shouldResumeRomTransfer = (input: RomResumeInput): boolean => {
  if (input.isHost || input.sharingDecision !== 'accepted' || input.hasRom) return false;
  if (input.askingOverEngine) return false;
  return input.transferState === 'resuming' || input.transferState === 'paused';
};

export function isRomSizeWithinLimit(byteLength: number): boolean {
  return Number.isInteger(byteLength) && byteLength > 0 && byteLength <= ROM_MAX_SIZE;
}

export function formatRomTransferId(attemptId: number, recipientSlot: number, romSha256: string): string {
  return `rom-${attemptId}-${recipientSlot}-${romSha256.slice(0, 16)}`;
}

export interface HostShareableRom {
  readonly sha256: string;
  readonly name: string;
  readonly bytes: Uint8Array;
}

export interface RomOfferMeta {
  readonly transferId: string;
  readonly senderSlot: number;
  readonly size: number;
  readonly sha256: string;
  readonly name?: string | undefined;
  readonly attemptId?: number | undefined;
}

export interface RomTransferCoordinatorOptions {
  readonly transfers: Pick<
    ControlTransferManager,
    | 'startSend'
    | 'expectReceive'
    | 'resumeTransfer'
    | 'confirmDelivery'
    | 'cancelAllSends'
    | 'cancelReceive'
    | 'getNextExpectedOffset'
    | 'syncRoomView'
  >;
  readonly onReceiverStep?: ((step: ReceiverStep) => void) | undefined;
  readonly onRomReceived?:
    | ((rom: { readonly sha256: string; readonly name: string; readonly bytes: Uint8Array }) => void)
    | undefined;
}

export interface RomReconnectResult {
  readonly step: ReceiverStep | null;
  readonly resumeOffset: number;
}

interface MutableStartSendArgs {
  transferId: string;
  recipientSlot: number;
  payload: Uint8Array;
  payloadSha256: string;
  attemptId?: number;
  initialOffset?: number;
}

interface MutableExpectReceiveArgs {
  transferId: string;
  senderSlot: number;
  totalBytes: number;
  expectedSha256: string;
  attemptId?: number;
}

/**
 * Coordinates Stage 7 in-room ROM sharing across `receiverStep` and `ControlTransferManager`
 * (bufferedAmount pacing, <= 128 MiB guard, ROM-change cancellation, and disconnect resume).
 */
export class RomTransferCoordinator {
  private readonly transfers: RomTransferCoordinatorOptions['transfers'];
  private readonly onReceiverStepCb: RomTransferCoordinatorOptions['onReceiverStep'];
  private readonly onRomReceivedCb: RomTransferCoordinatorOptions['onRomReceived'];

  private sharingEnabled = false;
  private hostRom: HostShareableRom | null = null;
  private receiver: Receiver = IDLE;
  private activeTransferId: string | null = null;
  private activeOffer: RomOfferMeta | null = null;
  private acceptedOffer = false;

  constructor(opts: RomTransferCoordinatorOptions) {
    this.transfers = opts.transfers;
    this.onReceiverStepCb = opts.onReceiverStep;
    this.onRomReceivedCb = opts.onRomReceived;
  }

  isSharingEnabled(): boolean {
    return this.sharingEnabled;
  }

  getReceiverState(): Receiver {
    return this.receiver;
  }

  getActiveTransferId(): string | null {
    return this.activeTransferId;
  }

  setSharingEnabled(enabled: boolean): void {
    this.sharingEnabled = enabled;
    if (!enabled) {
      this.transfers.cancelAllSends('error');
      if (this.receiver.phase !== 'idle' && this.receiver.phase !== 'complete') {
        this.applyReceiverEvent({ kind: 'sharing-off' });
        if (this.activeTransferId) this.transfers.cancelReceive(this.activeTransferId, 'error', true);
      }
    } else if (enabled && this.acceptedOffer && this.receiver.phase === 'paused') {
      this.applyReceiverEvent({ kind: 'sharing-on' });
    }
  }

  setHostRom(rom: HostShareableRom | null): void {
    if (rom && !isRomSizeWithinLimit(rom.bytes.byteLength)) {
      throw new RangeError(`ROM size ${rom.bytes.byteLength} exceeds ${ROM_MAX_SIZE} bytes`);
    }
    const changed = this.hostRom?.sha256 !== rom?.sha256;
    this.hostRom = rom;
    if (changed) {
      this.transfers.cancelAllSends('rom-changed');
      if (this.receiver.phase !== 'idle') this.resetReceiver('rom-changed');
    }
  }

  async shareRomToSlot(opts: {
    readonly transferId: string;
    readonly recipientSlot: number;
    readonly attemptId?: number | undefined;
    readonly initialOffset?: number | undefined;
  }): Promise<SenderProgress> {
    if (!this.sharingEnabled) throw new Error('ROM sharing is disabled');
    if (!this.hostRom) throw new Error('No host ROM loaded for sharing');
    if (!isRomSizeWithinLimit(this.hostRom.bytes.byteLength)) {
      throw new RangeError(`ROM size ${this.hostRom.bytes.byteLength} exceeds ${ROM_MAX_SIZE} bytes`);
    }
    const sendOpts: MutableStartSendArgs = {
      transferId: opts.transferId,
      recipientSlot: opts.recipientSlot,
      payload: this.hostRom.bytes,
      payloadSha256: this.hostRom.sha256,
    };
    if (opts.attemptId !== undefined) sendOpts.attemptId = opts.attemptId;
    if (opts.initialOffset !== undefined) sendOpts.initialOffset = opts.initialOffset;
    return this.transfers.startSend(sendOpts);
  }

  async resumeOrShareRomToSlot(opts: {
    readonly transferId: string;
    readonly recipientSlot: number;
    readonly offset: number;
    readonly attemptId?: number | undefined;
  }): Promise<SenderProgress> {
    if (!this.sharingEnabled) throw new Error('ROM sharing is disabled');
    const existing = this.transfers.resumeTransfer(opts.transferId, opts.offset);
    if (existing) return existing;
    return this.shareRomToSlot({
      transferId: opts.transferId,
      recipientSlot: opts.recipientSlot,
      attemptId: opts.attemptId,
      initialOffset: opts.offset,
    });
  }

  resumeHostSend(transferId: string, offset: number): SenderProgress | null {
    if (!this.sharingEnabled) return null;
    return this.transfers.resumeTransfer(transferId, offset);
  }

  confirmHostDelivery(transferId: string): boolean {
    return this.transfers.confirmDelivery(transferId);
  }

  acceptOffer(offer: RomOfferMeta): ReceiverStep {
    const prevId = this.activeTransferId;
    if (!isRomSizeWithinLimit(offer.size)) {
      if (prevId) this.transfers.cancelReceive(prevId, 'error', false);
      this.acceptedOffer = false;
      this.activeTransferId = null;
      this.activeOffer = null;
      return this.commitStep({ state: IDLE, next: 'abandoned', reason: 'tooLarge' });
    }
    if (prevId && prevId !== offer.transferId) this.transfers.cancelReceive(prevId, 'error', false);
    this.acceptedOffer = true;
    this.activeTransferId = offer.transferId;
    this.activeOffer = offer;
    this.applyReceiverEvent({ kind: 'accept' });
    const headerStep = this.applyReceiverEvent({
      kind: 'header',
      size: offer.size,
      hash: offer.sha256,
      name: offer.name,
    });
    if (headerStep.next === 'abandoned') {
      this.transfers.cancelReceive(offer.transferId, 'error', false);
      this.acceptedOffer = false;
      this.activeTransferId = null;
      this.activeOffer = null;
      return headerStep;
    }
    this.rearmExpectedReceive(offer);
    return this.applyReceiverEvent({ kind: 'channel' });
  }

  retry(): ReceiverStep {
    if (this.activeOffer) this.rearmExpectedReceive(this.activeOffer);
    return this.applyReceiverEvent({ kind: 'retry' });
  }

  cancel(): ReceiverStep {
    return this.resetReceiver();
  }

  handleReconnect(isHost: boolean, hasRom: boolean): RomReconnectResult {
    const resume = shouldResumeRomTransfer({
      isHost,
      sharingDecision: this.acceptedOffer ? 'accepted' : null,
      hasRom,
      transferState: this.receiver.phase,
      askingOverEngine: false,
    });
    if (!resume) return { step: null, resumeOffset: 0 };
    if (this.activeOffer) this.rearmExpectedReceive(this.activeOffer);
    const step = this.applyReceiverEvent({ kind: 'reconnected' });
    const offset =
      (this.activeTransferId ? this.transfers.getNextExpectedOffset(this.activeTransferId) : null) ??
      this.receiver.received;
    return { step, resumeOffset: offset };
  }

  syncRoomView(view: RoomView): void {
    this.transfers.syncRoomView(view);
    const activeHash = this.receiver.header?.hash;
    if (activeHash && view.romSha256 !== null && view.romSha256 !== activeHash) {
      this.resetReceiver();
    }
  }

  handleTransferEvent(event: TransferEvent): void {
    if (event.transferId !== this.activeTransferId) return;
    if (event.type === 'progress') {
      if (this.receiver.phase === 'resuming' || this.receiver.phase === 'paused') {
        this.applyReceiverEvent({ kind: 'channel' });
      }
      const delta = event.receivedBytes - this.receiver.received;
      if (delta > 0) this.applyReceiverEvent({ kind: 'chunk', bytes: delta });
      return;
    }
    if (event.type === 'received') {
      if (this.receiver.phase === 'resuming' || this.receiver.phase === 'paused') {
        this.applyReceiverEvent({ kind: 'channel' });
      }
      const targetSize = this.receiver.header?.size ?? event.payload.byteLength;
      if (this.receiver.received < targetSize) {
        const delta = targetSize - this.receiver.received;
        this.applyReceiverEvent({ kind: 'chunk', bytes: delta });
      }
      const step = this.applyReceiverEvent({ kind: 'complete' });
      if (step.next === 'finished' && this.receiver.header?.hash) {
        this.onRomReceivedCb?.({
          sha256: this.receiver.header.hash,
          name: this.receiver.header.name ?? 'shared-rom.z64',
          bytes: event.payload,
        });
      }
      return;
    }
    if (event.type === 'hash-mismatch') {
      this.resetReceiver();
      return;
    }
    if (event.type === 'cancelled') {
      if (event.role === 'sender') return;
      if (event.reason === 'rom-changed' || event.reason === 'attempt-closed') {
        this.resetReceiver();
      } else {
        this.applyReceiverEvent({ kind: this.receiver.phase === 'resuming' ? 'resume-timed-out' : 'closed' });
      }
    }
  }

  applyReceiverEvent(event: ReceiverEvent): ReceiverStep {
    const step = receiverStep(this.receiver, event);
    if ((event.kind === 'backoff-elapsed' || event.kind === 'sharing-on') && step.next === 'ask' && this.activeOffer) {
      this.rearmExpectedReceive(this.activeOffer);
    }
    return this.commitStep(step);
  }

  private rearmExpectedReceive(offer: RomOfferMeta): void {
    const expectOpts: MutableExpectReceiveArgs = {
      transferId: offer.transferId,
      senderSlot: offer.senderSlot,
      totalBytes: offer.size,
      expectedSha256: offer.sha256,
    };
    if (offer.attemptId !== undefined) expectOpts.attemptId = offer.attemptId;
    this.transfers.expectReceive(expectOpts);
  }

  private resetReceiver(reason: 'error' | 'rom-changed' = 'error'): ReceiverStep {
    const id = this.activeTransferId;
    this.acceptedOffer = false;
    this.activeTransferId = null;
    this.activeOffer = null;
    if (id) this.transfers.cancelReceive(id, reason, false);
    return this.applyReceiverEvent({ kind: 'reset' });
  }

  private commitStep(step: ReceiverStep): ReceiverStep {
    this.receiver = step.state;
    this.onReceiverStepCb?.(step);
    return step;
  }
}
