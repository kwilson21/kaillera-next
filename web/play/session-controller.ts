import type { GameMode, RoomView } from '../../shared/protocol/room-schemas.ts';
import { InputSabWriter } from '../input/input-sab.ts';
import { SabAudioRing } from '../audio/sab-audio-ring.ts';
import type { DesyncNotice } from '../netcode/rollback-types.ts';
import type { TransportAdapter } from '../netcode/transport-iface.ts';
import type { RomReadyMeta, RomReadyParams, RoomSettingsPatch, RoomWsClient } from '../transport/room-ws-client.ts';

export type PlayPhase = 'lobby' | 'loading-rom' | 'playing' | 'closed';

export interface PlayUiCallbacks {
  readonly onPhaseChange?: (phase: PlayPhase) => void;
  readonly onRoomView?: (view: RoomView) => void;
  readonly onDesyncBanner?: (notice: DesyncNotice) => void;
}

export interface PlaySessionDeps {
  readonly localPid: string;
  readonly wsClient: RoomWsClient;
  readonly transport: TransportAdapter;
  readonly inputSab: SharedArrayBuffer | null;
  readonly audioSab: SharedArrayBuffer | null;
  readonly callbacks?: PlayUiCallbacks;
}

/**
 * Phase 2 Pure-ESM Play Session Controller (ADR v3.1 D5, D7, D12, D14):
 * - RoomDO (`RoomView`) is the sole authority for roster, seats, and attempts
 * - Attempt changes atomically clear Input SAB latches and flush the Audio SAB ring
 * - Desync notices are strictly non-blocking (ZERO mid-match auto-resync);
 *   manual resync requires explicit `requestManualResync()` user action
 */
export class PlaySessionController {
  private localPid: string;
  private readonly wsClient: RoomWsClient;
  private readonly transport: TransportAdapter;
  private readonly inputWriter: InputSabWriter;
  private readonly audioRing: SabAudioRing;
  private readonly callbacks: PlayUiCallbacks;

  private phase: PlayPhase = 'lobby';
  private latestView: RoomView | null = null;
  private activeAttemptId = -1;
  private activeDesyncNotice: DesyncNotice | null = null;
  private manualResyncRequestsSent = 0;

  constructor(deps: PlaySessionDeps) {
    this.localPid = deps.localPid;
    this.wsClient = deps.wsClient;
    this.transport = deps.transport;
    this.inputWriter = new InputSabWriter(deps.inputSab);
    this.audioRing = new SabAudioRing(deps.audioSab);
    this.callbacks = deps.callbacks ?? {};
  }

  getPhase(): PlayPhase {
    return this.phase;
  }

  getLatestView(): RoomView | null {
    return this.latestView;
  }

  getLocalSlot(): number | null {
    if (!this.latestView) return null;
    const seat = this.latestView.seats.find((s) => s.pid === this.localPid);
    return seat ? seat.slot : null;
  }

  setLocalPid(pid: string): void {
    this.localPid = pid;
  }

  getActiveDesyncNotice(): DesyncNotice | null {
    return this.activeDesyncNotice;
  }

  getManualResyncRequestsSent(): number {
    return this.manualResyncRequestsSent;
  }

  /** Apply an authoritative RoomView broadcast from RoomDO. */
  handleRoomView(view: RoomView): void {
    this.latestView = view;

    if (view.attemptId !== this.activeAttemptId) {
      this.activeAttemptId = view.attemptId;
      this.activeDesyncNotice = null;
      // D12: clear latched buttons and flush audio ring on every attempt boundary.
      this.inputWriter.clearOnBlurOrAttemptChange();
      this.audioRing.flush();
    }

    const nextPhase: PlayPhase = view.state === 'closed' ? 'closed' : view.state === 'playing' ? 'playing' : 'lobby';
    if (nextPhase !== this.phase) {
      this.phase = nextPhase;
      this.callbacks.onPhaseChange?.(nextPhase);
    }

    this.callbacks.onRoomView?.(view);
  }

  /** Surface non-blocking desync banner for active attempt only (ignore stale attempts; zero auto-resync). */
  handleDesyncNotice(notice: DesyncNotice): void {
    if (notice.attemptId !== this.activeAttemptId) return;
    this.activeDesyncNotice = notice;
    this.callbacks.onDesyncBanner?.(notice);
  }

  /** Explicit user opt-in manual resync (D14); never invoked automatically. */
  requestManualResync(): boolean {
    const localSlot = this.getLocalSlot();
    if (localSlot === null || this.activeAttemptId < 0) return false;
    this.transport.sendControl({
      type: 'manual-resync-request',
      attemptId: this.activeAttemptId,
      requesterSlot: localSlot,
      reason: 'user-opt-in',
    });
    this.manualResyncRequestsSent += 1;
    return true;
  }

  /** Host action: start a new attempt with verified ROM SHA-256 and fixed delay. */
  startAttempt(opts: {
    readonly mode: GameMode;
    readonly delay: number;
    readonly romSha256: string;
    readonly sessionSaveHash: string | null;
  }): boolean {
    return this.wsClient.send({
      type: 'start-attempt',
      mode: opts.mode,
      delay: opts.delay,
      romSha256: opts.romSha256,
      sessionSaveHash: opts.sessionSaveHash,
    });
  }

  /** Host action: end the active attempt and return the room to the lobby. */
  endAttempt(attemptId: number): boolean {
    return this.wsClient.sendEndAttempt(attemptId);
  }

  sendRomReady(params: RomReadyParams | boolean, meta?: RomReadyMeta): boolean {
    return this.wsClient.sendRomReady(params, meta);
  }

  sendSetName(name: string): boolean {
    return this.wsClient.sendSetName(name);
  }

  sendUpdateRoomSettings(patch: RoomSettingsPatch): boolean {
    return this.wsClient.sendUpdateRoomSettings(patch);
  }

  sendClaimSlot(slot: number): boolean {
    return this.wsClient.sendClaimSlot(slot);
  }

  sendReleaseSlot(): boolean {
    return this.wsClient.sendReleaseSlot();
  }

  /** Respond to RoomDO seal-request for a departed slot within the 3 s budget. */
  reportDepartedSlotSeal(attemptId: number, departedSlot: number, highestContiguousFrame: number): boolean {
    return this.wsClient.reportSealFrame(attemptId, departedSlot, highestContiguousFrame);
  }

  handleWindowBlur(): void {
    this.inputWriter.clearOnBlurOrAttemptChange();
  }

  leave(): Promise<void> | undefined {
    this.phase = 'closed';
    this.inputWriter.clearOnBlurOrAttemptChange();
    this.audioRing.flush();
    this.transport.close();
    if (typeof this.wsClient.leaveAndAwaitAck === 'function') {
      return this.wsClient.leaveAndAwaitAck(400) ?? undefined;
    }
    this.wsClient.sendLeave();
    this.wsClient.close();
    return undefined;
  }

  close(): void {
    this.phase = 'closed';
    this.inputWriter.clearOnBlurOrAttemptChange();
    this.audioRing.flush();
    this.wsClient.close();
    this.transport.close();
  }
}
