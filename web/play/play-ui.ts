import type { GameMode, RoomView, SeatView } from '../../shared/protocol/room-schemas.ts';
import type { DesyncNotice } from '../netcode/rollback-types.ts';
import type { MatchSaveMeta } from './match-save-v2.ts';
import type { PlayPhase, PlaySessionController } from './session-controller.ts';
import { setShown } from './shell-binder.ts';

export interface PlaySeatDisplay {
  readonly slot: number;
  readonly label: string;
  readonly displayName: string;
  readonly occupied: boolean;
  readonly connected: boolean;
  readonly isLocal: boolean;
  readonly isMatchHost: boolean;
  readonly romReady: boolean;
  readonly sealedAtFrame: number | null;
}

export interface PlayUiState {
  readonly roomId: string | null;
  readonly phase: PlayPhase;
  readonly mode: GameMode;
  readonly attemptId: number;
  readonly delay: number;
  readonly localSlot: number | null;
  readonly seats: readonly PlaySeatDisplay[];
  readonly spectatorCount: number;
  readonly desyncNotice: DesyncNotice | null;
  readonly desyncBannerVisible: boolean;
  readonly manualResyncRequestsSent: number;
  readonly audioMuted: boolean;
  readonly audioFlushCount: number;
  readonly savedMatchPrompt: MatchSaveMeta | null;
  readonly statusMessage: string;
}

export interface PlayUiViewModelOptions {
  readonly controller: PlaySessionController;
  readonly onAudioMuteChange?: (muted: boolean) => void;
  readonly onAudioFlush?: () => void;
  readonly onManualResyncClick?: (() => void) | undefined;
  readonly shouldShowDesyncBanner?: (() => boolean) | undefined;
  readonly onResumeSavedMatch?: (meta: MatchSaveMeta) => void;
  readonly onDiscardSavedMatch?: (meta: MatchSaveMeta) => void;
  readonly onLeave?: () => void;
}

function buildSeatDisplay(seat: SeatView, localSlot: number | null, matchHostSlot: number | null): PlaySeatDisplay {
  const occupied = seat.pid !== null;
  const baseName = seat.name ?? (occupied ? (seat.pid ?? `P${seat.slot + 1}`) : 'Open');
  const tags: string[] = [];
  if (seat.slot === matchHostSlot && occupied) tags.push('Host');
  if (seat.slot === localSlot && occupied) tags.push('You');
  if (occupied && !seat.connected) tags.push('Disconnected');
  if (seat.sealedAtFrame !== null) tags.push(`Sealed@${seat.sealedAtFrame}`);
  const suffix = tags.length > 0 ? ` (${tags.join(', ')})` : '';
  return {
    slot: seat.slot,
    label: `P${seat.slot + 1}: ${baseName}${suffix}`,
    displayName: `${baseName}${suffix}`,
    occupied,
    connected: seat.connected,
    isLocal: seat.slot === localSlot,
    isMatchHost: seat.slot === matchHostSlot,
    romReady: seat.romReady,
    sealedAtFrame: seat.sealedAtFrame,
  };
}

function defaultEmptySeats(): readonly PlaySeatDisplay[] {
  const seats: PlaySeatDisplay[] = [];
  for (let slot = 0; slot < 4; slot += 1) {
    seats.push({
      slot,
      label: `P${slot + 1}: Open`,
      displayName: 'Open',
      occupied: false,
      connected: false,
      isLocal: false,
      isMatchHost: false,
      romReady: false,
      sealedAtFrame: null,
    });
  }
  return seats;
}

/**
 * Pure headless view-model for v2 Play UI (ADR v3.1 D5, D12, D14, D15).
 * - Mirrors RoomDO seats, fixed delay readout, and attempt state
 * - Surfaces non-blocking desync banner with explicit opt-in manual resync (zero auto-resync)
 * - Coordinates audio mute/flush and 2-minute match-save resume prompts
 * - Strictly excludes Encore queue/chat features
 */
export class PlayUiViewModel {
  private readonly controller: PlaySessionController;
  private readonly opts: PlayUiViewModelOptions;
  private readonly listeners = new Set<(state: PlayUiState) => void>();

  private state: PlayUiState;
  private applyingDesyncNotice = false;

  constructor(opts: PlayUiViewModelOptions) {
    this.controller = opts.controller;
    this.opts = opts;
    this.state = {
      roomId: null,
      phase: opts.controller.getPhase(),
      mode: 'rollback',
      attemptId: 0,
      delay: 0,
      localSlot: opts.controller.getLocalSlot(),
      seats: defaultEmptySeats(),
      spectatorCount: 0,
      desyncNotice: opts.controller.getActiveDesyncNotice(),
      desyncBannerVisible: false,
      manualResyncRequestsSent: opts.controller.getManualResyncRequestsSent(),
      audioMuted: false,
      audioFlushCount: 0,
      savedMatchPrompt: null,
      statusMessage: 'Ready.',
    };
  }

  getState(): PlayUiState {
    return this.state;
  }

  subscribe(listener: (state: PlayUiState) => void): () => void {
    this.listeners.add(listener);
    listener(this.state);
    return () => {
      this.listeners.delete(listener);
    };
  }

  applyRoomView(view: RoomView): void {
    const prevAttemptId = this.state.attemptId;
    this.controller.handleRoomView(view);
    const localSlot = this.controller.getLocalSlot();
    const seats: PlaySeatDisplay[] = [];
    for (const seat of view.seats) {
      seats.push(buildSeatDisplay(seat, localSlot, view.matchHostSlot));
    }

    const attemptChanged = view.attemptId !== prevAttemptId;
    this.updateState({
      ...this.state,
      roomId: view.roomId,
      phase: this.controller.getPhase(),
      mode: view.mode,
      attemptId: view.attemptId,
      delay: view.delay,
      localSlot,
      seats,
      spectatorCount: view.spectatorCount,
      desyncNotice: attemptChanged ? null : this.controller.getActiveDesyncNotice(),
      desyncBannerVisible: attemptChanged ? false : this.state.desyncBannerVisible,
      statusMessage: `Connected to ${view.roomId} (${view.state}, delay ${view.delay}f).`,
    });
  }

  /** Non-blocking desync notice: surfaces banner for active attempt ONLY, never auto-resyncs. */
  applyDesyncNotice(notice: DesyncNotice): void {
    if (this.applyingDesyncNotice) return;
    this.applyingDesyncNotice = true;
    try {
      const cur = this.controller.getActiveDesyncNotice();
      if (
        cur !== notice &&
        (!cur ||
          cur.attemptId !== notice.attemptId ||
          cur.frame !== notice.frame ||
          cur.remoteSlot !== notice.remoteSlot)
      ) {
        this.controller.handleDesyncNotice(notice);
      }
      const active = this.controller.getActiveDesyncNotice();
      if (!active || active.attemptId !== notice.attemptId || active.frame !== notice.frame) {
        return;
      }
      const showBanner = this.opts.shouldShowDesyncBanner ? this.opts.shouldShowDesyncBanner() : true;
      this.updateState({
        ...this.state,
        desyncNotice: active,
        desyncBannerVisible: showBanner,
        statusMessage: `Desync noticed at frame ${active.frame} vs P${active.remoteSlot + 1}.`,
      });
    } finally {
      this.applyingDesyncNotice = false;
    }
  }

  dismissDesyncBanner(): void {
    if (!this.state.desyncBannerVisible) return;
    this.updateState({
      ...this.state,
      desyncBannerVisible: false,
    });
  }

  /** Explicit user opt-in manual resync button action (D14). */
  clickManualResync(): boolean {
    const sent = this.controller.requestManualResync();
    const count = this.controller.getManualResyncRequestsSent();
    this.updateState({
      ...this.state,
      manualResyncRequestsSent: count,
      statusMessage: sent
        ? `Manual resync requested (attempt ${this.state.attemptId}).`
        : 'Manual resync unavailable before joining a seat.',
    });
    this.opts.onManualResyncClick?.();
    return sent;
  }

  toggleAudioMute(): boolean {
    const nextMuted = !this.state.audioMuted;
    this.opts.onAudioMuteChange?.(nextMuted);
    this.updateState({
      ...this.state,
      audioMuted: nextMuted,
      statusMessage: nextMuted ? 'Audio muted.' : 'Audio unmuted.',
    });
    return nextMuted;
  }

  flushAudio(): void {
    this.opts.onAudioFlush?.();
    const nextCount = this.state.audioFlushCount + 1;
    this.updateState({
      ...this.state,
      audioFlushCount: nextCount,
      statusMessage: 'Audio ring flushed.',
    });
  }

  setSavedMatchPrompt(meta: MatchSaveMeta | null): void {
    this.updateState({
      ...this.state,
      savedMatchPrompt: meta,
      statusMessage: meta
        ? `Saved match available from frame ${meta.frame} (2-minute return window).`
        : this.state.statusMessage,
    });
  }

  acceptSavedMatch(): boolean {
    const meta = this.state.savedMatchPrompt;
    if (!meta) return false;
    this.updateState({
      ...this.state,
      savedMatchPrompt: null,
      statusMessage: `Resuming saved match from frame ${meta.frame}.`,
    });
    this.opts.onResumeSavedMatch?.(meta);
    return true;
  }

  discardSavedMatch(): boolean {
    const meta = this.state.savedMatchPrompt;
    if (!meta) return false;
    this.opts.onDiscardSavedMatch?.(meta);
    this.updateState({
      ...this.state,
      savedMatchPrompt: null,
      statusMessage: 'Discarded saved match snapshot.',
    });
    return true;
  }

  setStatusMessage(message: string): void {
    this.updateState({
      ...this.state,
      statusMessage: message,
    });
  }

  leaveRoom(): void {
    this.controller.leave();
    this.opts.onLeave?.();
    this.updateState({
      ...this.state,
      phase: 'closed',
      desyncBannerVisible: false,
      savedMatchPrompt: null,
      statusMessage: 'Left room.',
    });
  }

  private updateState(next: PlayUiState): void {
    this.state = next;
    for (const listener of this.listeners) {
      listener(this.state);
    }
  }
}

export interface TextTarget {
  textContent: string | null;
}

export interface ToggleSectionTarget {
  hidden: boolean | string;
}

export interface ButtonTarget {
  textContent: string | null;
  disabled: boolean;
  setAttribute(name: string, value: string): void;
  addEventListener(type: 'click', listener: () => void): void;
  removeEventListener(type: 'click', listener: () => void): void;
}

export interface SeatsListTarget {
  replaceChildren(...nodes: ReadonlyArray<TextTarget>): void;
}

export interface PlayUiDomElements {
  readonly roomId: TextTarget;
  readonly phase: TextTarget;
  readonly mode: TextTarget;
  readonly delayReadout: TextTarget;
  readonly attemptId: TextTarget;
  readonly spectatorCount: TextTarget;
  readonly statusLine: TextTarget;
  readonly desyncBanner: ToggleSectionTarget;
  readonly desyncDetail: TextTarget;
  readonly manualResyncBtn: ButtonTarget;
  readonly desyncDismissBtn: ButtonTarget;
  readonly matchSaveBanner: ToggleSectionTarget;
  readonly matchSaveDetail: TextTarget;
  readonly matchSaveResumeBtn: ButtonTarget;
  readonly matchSaveDiscardBtn: ButtonTarget;
  readonly audioMuteBtn: ButtonTarget;
  readonly audioFlushBtn: ButtonTarget;
  readonly leaveBtn: ButtonTarget;
  readonly seatsList: SeatsListTarget;
  readonly createSeatItem: (label: string) => TextTarget;
  readonly renderSeats?: (seats: readonly PlaySeatDisplay[], spectatorCount: number, roomId: string | null) => void;
}

/**
 * Strict-CSP DOM binder for `PlayUiViewModel`.
 * Uses ONLY `textContent`, `hidden`, `disabled`, `setAttribute`, and `replaceChildren`
 * (zero `innerHTML`, zero inline styles, zero `window.*`).
 */
export function bindPlayUiDom(vm: PlayUiViewModel, el: PlayUiDomElements): () => void {
  const onManualResync = (): void => {
    vm.clickManualResync();
  };
  const onDesyncDismiss = (): void => {
    vm.dismissDesyncBanner();
  };
  const onAudioMute = (): void => {
    vm.toggleAudioMute();
  };
  const onAudioFlush = (): void => {
    vm.flushAudio();
  };
  const onMatchSaveResume = (): void => {
    vm.acceptSavedMatch();
  };
  const onMatchSaveDiscard = (): void => {
    vm.discardSavedMatch();
  };
  const onLeave = (): void => {
    vm.leaveRoom();
  };

  el.manualResyncBtn.addEventListener('click', onManualResync);
  el.desyncDismissBtn.addEventListener('click', onDesyncDismiss);
  el.audioMuteBtn.addEventListener('click', onAudioMute);
  el.audioFlushBtn.addEventListener('click', onAudioFlush);
  el.matchSaveResumeBtn.addEventListener('click', onMatchSaveResume);
  el.matchSaveDiscardBtn.addEventListener('click', onMatchSaveDiscard);
  el.leaveBtn.addEventListener('click', onLeave);

  const unsubscribe = vm.subscribe((state) => {
    el.roomId.textContent = state.roomId ?? '—';
    el.phase.textContent = state.phase;
    el.mode.textContent = state.mode === 'lockstep' ? 'classic' : state.mode;
    el.delayReadout.textContent = `${state.delay}f`;
    el.attemptId.textContent = String(state.attemptId);
    el.spectatorCount.textContent = String(state.spectatorCount);
    el.statusLine.textContent = state.statusMessage;

    setShown(el.desyncBanner, state.desyncBannerVisible);
    if (state.desyncNotice) {
      el.desyncDetail.textContent =
        `Frame ${state.desyncNotice.frame} mismatch with P${state.desyncNotice.remoteSlot + 1}. ` +
        `Local 0x${state.desyncNotice.localRdramHash.toString(16)} vs remote 0x${state.desyncNotice.remoteRdramHash.toString(16)}.`;
    }
    el.manualResyncBtn.disabled = state.localSlot === null || state.attemptId < 0;

    setShown(el.matchSaveBanner, state.savedMatchPrompt !== null);
    if (state.savedMatchPrompt) {
      el.matchSaveDetail.textContent =
        `Room ${state.savedMatchPrompt.roomId} frame ${state.savedMatchPrompt.frame} ` +
        `(${state.savedMatchPrompt.mode}, delay ${state.savedMatchPrompt.delay}f).`;
    }

    el.audioMuteBtn.textContent = state.audioMuted ? 'Unmute Audio' : 'Mute Audio';
    el.audioMuteBtn.setAttribute('aria-pressed', state.audioMuted ? 'true' : 'false');

    const seatItems: TextTarget[] = [];
    for (const seat of state.seats) {
      seatItems.push(el.createSeatItem(seat.label));
    }
    el.seatsList.replaceChildren(...seatItems);
    el.renderSeats?.(state.seats, state.spectatorCount, state.roomId);
  });

  return () => {
    unsubscribe();
    el.manualResyncBtn.removeEventListener('click', onManualResync);
    el.desyncDismissBtn.removeEventListener('click', onDesyncDismiss);
    el.audioMuteBtn.removeEventListener('click', onAudioMute);
    el.audioFlushBtn.removeEventListener('click', onAudioFlush);
    el.matchSaveResumeBtn.removeEventListener('click', onMatchSaveResume);
    el.matchSaveDiscardBtn.removeEventListener('click', onMatchSaveDiscard);
    el.leaveBtn.removeEventListener('click', onLeave);
  };
}
