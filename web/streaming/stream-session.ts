import { INPUT_WIRE_VERSION, MAX_PLAYERS } from '../../shared/constants.ts';
import type { RoomView } from '../../shared/protocol/room-schemas.ts';
import { NEUTRAL_INPUT, encodeInputPacket, inputsEqual, type N64Input } from '../../shared/protocol/wire-codec.ts';
import { seatMaskOf } from '../../shared/protocol/seat-mask.ts';
import type { RemoteMediaStreamLike, StreamViewerHandle } from './stream-viewer.ts';

export const DEFAULT_INPUT_RESEND_MS = 100;

export type StreamParticipantRole = 'host' | 'stream-guest' | 'watcher';
export type StreamTransportState = 'connected' | 'reconnecting' | 'disconnected' | 'closed';

export interface StreamPublicationBinding {
  readonly attemptId: number;
  readonly publisherId: string;
  readonly hostSlot: number;
  readonly videoTrackId: string | null;
  readonly audioTrackId: string | null;
}

export interface StreamAcceptResult {
  readonly accepted: boolean;
  readonly reason:
    | 'accepted'
    | 'disposed'
    | 'inactive-attempt'
    | 'stale-attempt'
    | 'unauthorized-publisher'
    | 'host-does-not-attach-remote';
  readonly hasVideo: boolean;
  readonly hasAudio: boolean;
}

export interface StreamSyncOutcome {
  readonly active: boolean;
  readonly role: StreamParticipantRole | null;
  readonly attemptId: number | null;
  readonly publisherId: string | null;
}

export interface StreamReconnectOutcome {
  readonly resumedMedia: boolean;
  readonly resumedInput: boolean;
}

export interface StreamSessionOptions {
  readonly viewer: StreamViewerHandle;
  readonly getLocalSlot: () => number | null;
  readonly sendInputPacket: (payload: Uint8Array) => void;
  readonly readGuestInput?: () => N64Input;
  readonly now?: () => number;
  readonly inputResendIntervalMs?: number;
  readonly onResumeSubscription?: (attemptId: number, publisherId: string) => void;
  readonly onPublicationBound?: (binding: StreamPublicationBinding) => void;
  readonly onAttemptEnded?: (attemptId: number) => void;
}

export interface StreamSessionSnapshot {
  readonly attemptId: number | null;
  readonly publisherId: string | null;
  readonly hostSlot: number | null;
  readonly localSlot: number | null;
  readonly role: StreamParticipantRole | null;
  readonly transportConnected: boolean;
  readonly mediaAttached: boolean;
  readonly hasVideo: boolean;
  readonly hasAudio: boolean;
  readonly publication: StreamPublicationBinding | null;
}

export class StreamSession {
  private readonly opts: StreamSessionOptions;
  private readonly now: () => number;
  private readonly inputResendIntervalMs: number;
  private disposed = false;
  private watchingOverride = false;
  private activeAttemptId: number | null = null;
  private activePublisherId: string | null = null;
  private hostSlot: number | null = null;
  private localSlot: number | null = null;
  private role: StreamParticipantRole | null = null;
  private publication: StreamPublicationBinding | null = null;
  private transportConnected = true;
  private needsReconnectResume = false;
  private mediaAttached = false;
  private hasVideo = false;
  private hasAudio = false;
  private lastSentInput: N64Input | null = null;
  private lastInputSentAtMs = 0;

  constructor(opts: StreamSessionOptions) {
    this.opts = opts;
    this.now = opts.now ?? (() => Date.now());
    this.inputResendIntervalMs = opts.inputResendIntervalMs ?? DEFAULT_INPUT_RESEND_MS;
  }

  getSnapshot(): StreamSessionSnapshot {
    return {
      attemptId: this.activeAttemptId,
      publisherId: this.activePublisherId,
      hostSlot: this.hostSlot,
      localSlot: this.localSlot,
      role: this.role,
      transportConnected: this.transportConnected,
      mediaAttached: this.mediaAttached,
      hasVideo: this.hasVideo,
      hasAudio: this.hasAudio,
      publication: this.publication,
    };
  }

  private resetInputState(): void {
    this.lastSentInput = null;
    this.lastInputSentAtMs = 0;
  }

  watchInstead(): void {
    if (this.disposed) return;
    this.watchingOverride = true;
    if (this.role !== 'host') {
      if (this.role === 'stream-guest') {
        this.role = 'watcher';
        this.resetInputState();
      }
      this.opts.viewer.setRole('watcher');
    }
  }

  syncRoomView(view: RoomView): StreamSyncOutcome {
    if (this.disposed) return { active: false, role: null, attemptId: null, publisherId: null };
    if (view.state !== 'playing' || view.attemptId < 1) {
      const endedAttempt = this.activeAttemptId;
      this.clearAttemptState();
      if (endedAttempt !== null) this.opts.onAttemptEnded?.(endedAttempt);
      return { active: false, role: null, attemptId: null, publisherId: null };
    }

    const nextHostSlot = view.matchHostSlot;
    const nextPublisherId = nextHostSlot !== null ? (view.seats[nextHostSlot]?.pid ?? null) : null;
    const nextLocalSlot = this.opts.getLocalSlot();
    const mask = seatMaskOf(view);
    const isHost = nextHostSlot !== null && nextLocalSlot === nextHostSlot;
    const inAttempt =
      nextLocalSlot !== null &&
      nextLocalSlot >= 0 &&
      nextLocalSlot < MAX_PLAYERS &&
      (mask & (1 << nextLocalSlot)) !== 0;
    const watchRequested = this.watchingOverride || this.opts.viewer.isWatchInsteadActive();
    let nextRole: StreamParticipantRole;
    if (view.mode === 'streaming') {
      nextRole = isHost ? 'host' : !watchRequested && nextHostSlot !== null && inAttempt ? 'stream-guest' : 'watcher';
    } else if (isHost) {
      nextRole = 'host';
    } else if (!inAttempt || watchRequested) {
      nextRole = 'watcher';
    } else {
      const endedAttempt = this.activeAttemptId;
      this.clearAttemptState();
      if (endedAttempt !== null) this.opts.onAttemptEnded?.(endedAttempt);
      return { active: false, role: null, attemptId: null, publisherId: null };
    }

    if (this.activeAttemptId !== view.attemptId || this.activePublisherId !== nextPublisherId) {
      this.opts.viewer.detach();
      this.publication = null;
      this.mediaAttached = false;
      this.hasVideo = false;
      this.hasAudio = false;
      this.resetInputState();
    }

    this.activeAttemptId = view.attemptId;
    this.activePublisherId = nextPublisherId;
    this.hostSlot = nextHostSlot;
    this.localSlot = nextLocalSlot;
    this.role = nextRole;
    if (nextRole !== 'host') {
      this.opts.viewer.setRole(nextRole === 'stream-guest' ? 'streaming-guest' : 'watcher');
    }

    return {
      active: true,
      role: nextRole,
      attemptId: view.attemptId,
      publisherId: nextPublisherId,
    };
  }

  bindPublication(binding: StreamPublicationBinding): boolean {
    if (this.disposed || this.activeAttemptId === null || this.activeAttemptId < 1) return false;
    if (binding.attemptId !== this.activeAttemptId) return false;
    if (this.activePublisherId !== null && binding.publisherId !== this.activePublisherId) return false;
    if (this.hostSlot === null || binding.hostSlot !== this.hostSlot) return false;
    this.activePublisherId = binding.publisherId;
    this.publication = binding;
    this.opts.onPublicationBound?.(binding);
    return true;
  }

  private rejectRemoteAccept(attemptId: number, publisherId: string): StreamAcceptResult | null {
    const fail = (reason: StreamAcceptResult['reason']): StreamAcceptResult => ({
      accepted: false,
      reason,
      hasVideo: false,
      hasAudio: false,
    });
    if (this.disposed) return fail('disposed');
    if (this.activeAttemptId === null || this.activeAttemptId < 1) return fail('inactive-attempt');
    if (attemptId !== this.activeAttemptId) return fail('stale-attempt');
    if (this.activePublisherId === null || publisherId !== this.activePublisherId)
      return fail('unauthorized-publisher');
    if (this.role === 'host') return fail('host-does-not-attach-remote');
    return null;
  }

  acceptRemoteStream(attemptId: number, publisherId: string, stream: RemoteMediaStreamLike): StreamAcceptResult {
    const rejected = this.rejectRemoteAccept(attemptId, publisherId);
    if (rejected) return rejected;

    this.opts.viewer.attachStream(stream);
    const hasVideo = stream.getVideoTracks().length > 0;
    const hasAudio = stream.getAudioTracks().length > 0;
    this.hasVideo = hasVideo;
    this.hasAudio = this.hasAudio || hasAudio;
    this.mediaAttached = this.hasVideo || this.hasAudio;
    return { accepted: true, reason: 'accepted', hasVideo: this.hasVideo, hasAudio: this.hasAudio };
  }

  acceptRemoteAudioStream(attemptId: number, publisherId: string, stream: RemoteMediaStreamLike): StreamAcceptResult {
    const rejected = this.rejectRemoteAccept(attemptId, publisherId);
    if (rejected) return rejected;

    this.opts.viewer.attachAudioStream(stream);
    const hasAudio = stream.getAudioTracks().length > 0;
    this.hasAudio = this.hasAudio || hasAudio;
    this.mediaAttached = this.mediaAttached || hasAudio;
    return { accepted: true, reason: 'accepted', hasVideo: this.hasVideo, hasAudio: this.hasAudio };
  }

  handleHostTrackReplaced(
    attemptId: number,
    publisherId: string,
    nextStream: RemoteMediaStreamLike,
  ): StreamAcceptResult {
    return this.acceptRemoteStream(attemptId, publisherId, nextStream);
  }

  sendGuestInput(input: N64Input, force = false): boolean {
    if (this.disposed || !this.transportConnected) return false;
    if (this.role !== 'stream-guest' || !this.opts.viewer.canSendInputs()) return false;
    if (this.activeAttemptId === null || this.activeAttemptId < 1 || this.localSlot === null) return false;
    const now = this.now();
    const unchanged = this.lastSentInput !== null && inputsEqual(input, this.lastSentInput);
    if (!force && unchanged && now - this.lastInputSentAtMs < this.inputResendIntervalMs) return false;

    const packet = encodeInputPacket({
      version: INPUT_WIRE_VERSION,
      attemptId: this.activeAttemptId,
      slot: this.localSlot,
      startFrame: 0,
      ackFrame: -1,
      frames: [input],
    });
    this.lastSentInput = input;
    this.lastInputSentAtMs = now;
    this.opts.sendInputPacket(packet);
    return true;
  }

  tick(): boolean {
    const input = this.opts.readGuestInput?.() ?? this.lastSentInput;
    if (!input) return false;
    return this.sendGuestInput(input);
  }

  handleTransportState(state: StreamTransportState): StreamReconnectOutcome {
    if (this.disposed) return { resumedMedia: false, resumedInput: false };
    if (state !== 'connected') {
      this.transportConnected = false;
      this.needsReconnectResume = state !== 'closed';
      this.resetInputState();
      return { resumedMedia: false, resumedInput: false };
    }

    this.transportConnected = true;
    if (!this.needsReconnectResume || this.activeAttemptId === null || this.activePublisherId === null) {
      return { resumedMedia: false, resumedInput: false };
    }
    this.needsReconnectResume = false;
    this.opts.onResumeSubscription?.(this.activeAttemptId, this.activePublisherId);
    const resumedInput =
      this.role === 'stream-guest' ? this.sendGuestInput(this.opts.readGuestInput?.() ?? NEUTRAL_INPUT, true) : false;
    return { resumedMedia: true, resumedInput };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.watchingOverride = false;
    this.clearAttemptState();
    this.opts.viewer.dispose();
  }

  private clearAttemptState(): void {
    this.activeAttemptId = null;
    this.activePublisherId = null;
    this.hostSlot = null;
    this.localSlot = null;
    this.role = null;
    this.publication = null;
    this.needsReconnectResume = false;
    this.mediaAttached = false;
    this.hasVideo = false;
    this.hasAudio = false;
    this.resetInputState();
    this.opts.viewer.detach();
  }
}
