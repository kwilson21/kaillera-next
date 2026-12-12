import type { N64Input } from '../../shared/protocol/wire-codec.ts';
import type { RoomView } from '../../shared/protocol/room-schemas.ts';
import {
  startHostStreamCapture,
  type CaptureCanvasLike,
  type CaptureTrackLike,
  type HostStreamCaptureHandle,
  type HostStreamCaptureOptions,
} from '../streaming/stream-capture.ts';
import {
  DEFAULT_INPUT_RESEND_MS,
  StreamSession,
  type StreamSessionOptions,
  type StreamSessionSnapshot,
  type StreamTransportState,
} from '../streaming/stream-session.ts';
import type { RemoteMediaStreamLike, StreamViewerHandle } from '../streaming/stream-viewer.ts';
import type {
  SfuMediaSenderLike,
  SfuMediaTrackLike,
  SfuPublishedTrack,
  SfuRemoteMediaEvent,
} from '../transport/sfu-adapter.ts';
import { startShellWait } from './shell-waits.ts';

export const DEFAULT_STREAM_TRACK_NAMES = ['kaillera-video', 'kaillera-audio'] as const;
const SUBSCRIBE_RETRY_INTERVAL_MS = 500;
const MAX_SUBSCRIBE_RETRIES = 10;
const SUBSCRIBE_RETRY_DEADLINE_MS = 15_000;
const PUBLISH_RETRY_DELAYS_MS = [500, 1000, 2000, 4000] as const;

export interface StreamSfuPort {
  sendInputs(payload: Uint8Array, targetSlot?: number): void;
  isConnected?(): boolean;
  getState?(): string;
  publishMediaTracks?(tracks: readonly SfuMediaTrackLike[]): Promise<readonly SfuPublishedTrack[]>;
  unpublishMediaTracks?(): Promise<void>;
  subscribeRemoteMedia?(
    publisherSessionId: string,
    publisherSlot: number,
    trackNames: readonly string[],
  ): Promise<boolean>;
  onRemoteMedia?(handler: (event: SfuRemoteMediaEvent) => void): () => void;
}

export interface StreamBinderOptions {
  readonly sfu: StreamSfuPort;
  readonly viewer: StreamViewerHandle;
  readonly getLocalSlot: () => number | null;
  readonly getSourceCanvas?: (() => CaptureCanvasLike | null) | undefined;
  readonly getAudioTrack?: (() => CaptureTrackLike | null) | undefined;
  readonly readGuestInput?: (() => N64Input) | undefined;
  readonly startCapture?: ((opts: HostStreamCaptureOptions) => HostStreamCaptureHandle) | undefined;
  readonly captureConfig?: Omit<HostStreamCaptureOptions, 'sourceCanvas' | 'audioTrack' | 'onLog'> | undefined;
  readonly now?: (() => number) | undefined;
  readonly scheduleRetry?: ((onReady: () => void, delayMs: number) => () => void) | undefined;
  readonly inputResendIntervalMs?: number | undefined;
  readonly onPublicationError?: ((message: string) => void) | undefined;
  readonly onLog?: ((message: string) => void) | undefined;
}

export interface StreamBinderSnapshot {
  readonly session: StreamSessionSnapshot;
  readonly capturing: boolean;
  readonly publishing: boolean;
  readonly hasAudioSender: boolean;
  readonly subscribedKey: string | null;
}

export interface StreamBinderHandle {
  syncRoomView(view: RoomView): void;
  setHostCanvas(canvas: CaptureCanvasLike | null): Promise<void>;
  refreshHostAudioTrack(): Promise<void>;
  handleTransportState(state: StreamTransportState): void;
  sendGuestInput(input: N64Input, force?: boolean): boolean;
  tick(): boolean;
  watchInstead(): void;
  getSnapshot(): StreamBinderSnapshot;
  dispose(): void;
}

const wrapSingleTrackStream = (track: SfuMediaTrackLike): RemoteMediaStreamLike =>
  typeof MediaStream === 'function' && typeof MediaStreamTrack === 'function' && track instanceof MediaStreamTrack
    ? new MediaStream([track])
    : {
        getTracks: () => [track],
        getVideoTracks: () => (track.kind === 'video' ? [track] : []),
        getAudioTracks: () => (track.kind === 'audio' ? [track] : []),
      };

const asMediaSender = (sender: SfuMediaSenderLike) => ({
  get track(): CaptureTrackLike | null {
    return sender.track;
  },
  replaceTrack: (withTrack: CaptureTrackLike | null) => sender.replaceTrack(withTrack),
});

function findHostSfuSessionId(view: RoomView | null): { readonly slot: number; readonly sessionId: string } | null {
  const peer = view && view.matchHostSlot !== null ? view.sfuPeers?.find((p) => p.slot === view.matchHostSlot) : null;
  return peer ? { slot: peer.slot, sessionId: peer.sessionId } : null;
}

export function createStreamBinder(opts: StreamBinderOptions): StreamBinderHandle {
  const startCapture = opts.startCapture ?? startHostStreamCapture;
  let [disposed, latestView]: [boolean, RoomView | null] = [false, null];
  let hostCanvasOverride: CaptureCanvasLike | null | undefined;
  let hostAttemptId: number | null = null;
  let capture: HostStreamCaptureHandle | null = null;
  let hostPublishChain: Promise<void> = Promise.resolve();
  let boundVideoSender: ReturnType<typeof asMediaSender> | null = null;
  let boundAudioSender: ReturnType<typeof asMediaSender> | null = null;
  let [hostMediaGen, publishing, needsUnpublishBeforePub] = [0, false, false];
  let pubRetryCount = 0;
  let cancelPubRetry: (() => void) | null = null;
  const now = opts.now ?? (() => Date.now());
  const scheduleRetry =
    opts.scheduleRetry ?? ((fn: () => void, ms: number) => startShellWait('sfu-attach-connect', fn, ms).cancel);
  let [subGen, subscribedKey, subInFlightKey]: [number, string | null, string | null] = [0, null, null];
  let subscribedMode: 'none' | 'video-only' | 'full' = 'none';
  let subRetry: { key: string; count: number; startedAt: number; nextAt: number } | null = null;

  const isTransportConnected = (): boolean =>
    opts.sfu.isConnected ? opts.sfu.isConnected() : opts.sfu.getState ? opts.sfu.getState() === 'connected' : true;

  const resetSub = () =>
    void ((subGen += 1), (subscribedKey = subInFlightKey = subRetry = null), (subscribedMode = 'none'));
  const clearPubRetry = () => {
    cancelPubRetry?.();
    cancelPubRetry = null;
  };
  const baseSessionOpts: StreamSessionOptions = {
    viewer: opts.viewer,
    getLocalSlot: opts.getLocalSlot,
    sendInputPacket: (payload) => opts.sfu.sendInputs(payload),
    now,
    inputResendIntervalMs: opts.inputResendIntervalMs ?? DEFAULT_INPUT_RESEND_MS,
    onResumeSubscription: () => (resetSub(), latestView && maybeSubscribeFromView(latestView)),
    onAttemptEnded: () => (cleanupHostMedia(true), resetSub()),
  };
  const session = new StreamSession(
    opts.readGuestInput ? { ...baseSessionOpts, readGuestInput: opts.readGuestInput } : baseSessionOpts,
  );

  const enqueueHostOp = (fn: () => Promise<void>): Promise<void> => {
    const run = hostPublishChain.then(fn, fn);
    hostPublishChain = run.catch(() => {});
    return run;
  };

  const unbindSenders = (): void => {
    if (capture && boundVideoSender) capture.unbindSender(boundVideoSender);
    if (capture && boundAudioSender) capture.unbindSender(boundAudioSender);
    [boundVideoSender, boundAudioSender] = [null, null];
  };

  const resetHostPublish = (): void => {
    clearPubRetry();
    if (boundVideoSender || boundAudioSender) needsUnpublishBeforePub = true;
    [hostMediaGen, publishing] = [hostMediaGen + 1, false];
    unbindSenders();
  };

  function cleanupHostMedia(shouldUnpublish: boolean): void {
    const wasActive = capture !== null || publishing || hostAttemptId !== null;
    resetHostPublish();
    pubRetryCount = 0;
    needsUnpublishBeforePub = false;
    hostAttemptId = null;
    const prevCapture = capture;
    capture = null;
    prevCapture?.stop();
    if (shouldUnpublish && wasActive && opts.sfu.unpublishMediaTracks) {
      void enqueueHostOp(() => opts.sfu.unpublishMediaTracks?.() ?? Promise.resolve()).catch((err) =>
        opts.onLog?.(`stream unpublish error: ${err instanceof Error ? err.message : String(err)}`),
      );
    }
  }

  function resolveSourceCanvas(): CaptureCanvasLike | null {
    return hostCanvasOverride !== undefined ? hostCanvasOverride : (opts.getSourceCanvas?.() ?? null);
  }

  function publishCapturedTracks(attemptId: number, publisherId: string, hostSlot: number, gen: number): void {
    if (disposed || gen !== hostMediaGen || !capture || !opts.sfu.publishMediaTracks || !isTransportConnected()) return;
    clearPubRetry();
    publishing = true;
    let pubSucceeded = false;
    void enqueueHostOp(async () => {
      if (disposed || gen !== hostMediaGen || !capture || !isTransportConnected()) return;
      if (needsUnpublishBeforePub || boundVideoSender || boundAudioSender) {
        const bestEffort = needsUnpublishBeforePub;
        needsUnpublishBeforePub = false;
        await (bestEffort ? opts.sfu.unpublishMediaTracks?.().catch(() => {}) : opts.sfu.unpublishMediaTracks?.());
        unbindSenders();
      }
      if (disposed || gen !== hostMediaGen || !capture || !isTransportConnected()) return;
      const videoTrack = capture.getVideoTrack();
      if (!videoTrack) return;
      const audioTrack = capture.getAudioTrack();
      const tracks: SfuMediaTrackLike[] = audioTrack ? [videoTrack, audioTrack] : [videoTrack];
      const published = await opts.sfu.publishMediaTracks?.(tracks);
      if (disposed || gen !== hostMediaGen || !capture) {
        if (published && published.length > 0) await opts.sfu.unpublishMediaTracks?.().catch(() => {});
        return;
      }
      if (!published) return;
      const [ve, ae] = [published.find((p) => p.kind === 'video'), published.find((p) => p.kind === 'audio')];
      boundVideoSender = ve?.sender ? asMediaSender(ve.sender) : null;
      boundAudioSender = ae?.sender ? asMediaSender(ae.sender) : null;
      if (boundVideoSender) capture.bindVideoSender(boundVideoSender);
      if (boundAudioSender) capture.bindAudioSender(boundAudioSender);
      const [curV, curA] = [capture.getVideoTrack(), capture.getAudioTrack()];
      const effV =
        curV && curV !== videoTrack && boundVideoSender
          ? (await boundVideoSender.replaceTrack(curV), curV)
          : videoTrack;
      const effA =
        curA !== audioTrack && boundAudioSender ? (await boundAudioSender.replaceTrack(curA), curA) : audioTrack;
      if (disposed || gen !== hostMediaGen || !capture) return;
      const [vid, aid] = [effV.id ?? ve?.trackName ?? null, effA ? (effA.id ?? ae?.trackName ?? null) : null];
      session.bindPublication({ attemptId, publisherId, hostSlot, videoTrackId: vid, audioTrackId: aid });
      pubRetryCount = 0;
      pubSucceeded = true;
    })
      .catch((err) => {
        if (gen !== hostMediaGen) return;
        opts.onPublicationError?.(err instanceof Error ? err.message : String(err));
        if (
          !disposed &&
          !boundVideoSender &&
          isTransportConnected() &&
          pubRetryCount < PUBLISH_RETRY_DELAYS_MS.length
        ) {
          const delayMs = PUBLISH_RETRY_DELAYS_MS[pubRetryCount++] ?? 4000;
          cancelPubRetry = scheduleRetry(() => {
            cancelPubRetry = null;
            if (!disposed && gen === hostMediaGen && !publishing && !boundVideoSender && isTransportConnected()) {
              publishCapturedTracks(attemptId, publisherId, hostSlot, gen);
            }
          }, delayMs);
        }
      })
      .finally(() => {
        if (gen !== hostMediaGen) return;
        publishing = false;
        if (pubSucceeded && !disposed && capture?.getAudioTrack() && !boundAudioSender && isTransportConnected())
          publishCapturedTracks(attemptId, publisherId, hostSlot, gen);
      });
  }

  function ensureHostStreaming(attemptId: number, publisherId: string | null, hostSlot: number | null): void {
    if (disposed || !publisherId || hostSlot === null) return;
    if (hostAttemptId !== attemptId) cleanupHostMedia(hostAttemptId !== null);
    hostAttemptId = attemptId;
    const canvas = resolveSourceCanvas();
    if (!canvas) return;
    const audioTrack = opts.getAudioTrack?.() ?? null;
    if (!capture) {
      const baseCap: HostStreamCaptureOptions = { ...opts.captureConfig, sourceCanvas: canvas, audioTrack };
      capture = startCapture(opts.onLog ? { ...baseCap, onLog: opts.onLog } : baseCap);
    }
    if (audioTrack && capture.getAudioTrack() !== audioTrack) void capture.setAudioTrack(audioTrack).catch(() => {});
    if (!publishing && (boundVideoSender === null || (boundAudioSender === null && audioTrack !== null))) {
      publishCapturedTracks(attemptId, publisherId, hostSlot, hostMediaGen);
    }
  }

  function scheduleSubRetry(key: string): void {
    const t = now();
    if (subRetry?.key !== key) subRetry = { key, count: 0, startedAt: t, nextAt: t + SUBSCRIBE_RETRY_INTERVAL_MS };
    else if (subRetry.count >= MAX_SUBSCRIBE_RETRIES || t - subRetry.startedAt >= SUBSCRIBE_RETRY_DEADLINE_MS)
      subRetry = null;
    else subRetry.nextAt = t + SUBSCRIBE_RETRY_INTERVAL_MS;
  }

  function maybeSubscribeFromView(view: RoomView): void {
    const snap = session.getSnapshot();
    if (disposed || snap.role === null || snap.role === 'host' || snap.attemptId === null || !snap.publisherId) return;
    if (!isTransportConnected() || !opts.sfu.subscribeRemoteMedia) return;
    const hostPeer = findHostSfuSessionId(view);
    if (!hostPeer) return;
    const key = `${snap.attemptId}:${hostPeer.slot}:${hostPeer.sessionId}:${snap.publisherId}`;
    if ((subscribedKey === key && subscribedMode === 'full') || subInFlightKey === key) return;
    const upgradingAudio = subscribedKey === key && subscribedMode === 'video-only';
    if (subRetry && subRetry.key !== key) subRetry = null;
    if (!upgradingAudio) {
      subscribedKey = null;
      subscribedMode = 'none';
    }
    const gen = ++subGen;
    subInFlightKey = key;
    const trySub = async (names: readonly string[]): Promise<boolean> => {
      try {
        return (await opts.sfu.subscribeRemoteMedia?.(hostPeer.sessionId, hostPeer.slot, names)) ?? false;
      } catch (err) {
        if (!disposed && gen === subGen)
          opts.onLog?.(`stream subscribe error: ${err instanceof Error ? err.message : String(err)}`);
        return false;
      }
    };
    void (async () => {
      if (upgradingAudio) {
        const audioOk = await trySub([DEFAULT_STREAM_TRACK_NAMES[1]]);
        if (gen === subGen && subInFlightKey === key) subInFlightKey = null;
        if (disposed || gen !== subGen) return;
        if (audioOk) [subscribedMode, subRetry] = ['full', null];
        else scheduleSubRetry(key);
        return;
      }
      const fullOk = await trySub([...DEFAULT_STREAM_TRACK_NAMES]);
      if (fullOk) {
        if (gen === subGen && subInFlightKey === key) subInFlightKey = null;
        if (!disposed && gen === subGen) [subscribedKey, subscribedMode, subRetry] = [key, 'full', null];
        return;
      }
      const videoOk =
        !disposed && gen === subGen && isTransportConnected() ? await trySub([DEFAULT_STREAM_TRACK_NAMES[0]]) : false;
      if (gen === subGen && subInFlightKey === key) subInFlightKey = null;
      if (disposed || gen !== subGen) return;
      if (videoOk) {
        [subscribedKey, subscribedMode] = [key, 'video-only'];
        scheduleSubRetry(key);
      } else {
        scheduleSubRetry(key);
      }
    })();
  }

  function maybeRetrySubscribe(): void {
    if (disposed || !latestView || !subRetry || subscribedMode === 'full' || subInFlightKey !== null) return;
    if (!isTransportConnected()) return;
    const t = now();
    if (subRetry.count >= MAX_SUBSCRIBE_RETRIES || t - subRetry.startedAt >= SUBSCRIBE_RETRY_DEADLINE_MS)
      return void (subRetry = null);
    if (t < subRetry.nextAt) return;
    subRetry.count += 1;
    maybeSubscribeFromView(latestView);
  }

  function handleRemoteMedia(ev: SfuRemoteMediaEvent): void {
    const snap = session.getSnapshot();
    if (disposed || snap.role === null || snap.role === 'host') return;
    if (snap.attemptId === null || snap.publisherId === null) return;
    if (snap.hostSlot !== null && ev.slot >= 0 && ev.slot !== snap.hostSlot) return;
    const expectedSfuSessionId = findHostSfuSessionId(latestView)?.sessionId ?? null;
    if (expectedSfuSessionId && ev.sessionId && ev.sessionId !== expectedSfuSessionId) return;

    const stream = ev.stream ?? wrapSingleTrackStream(ev.track);
    if (stream.getVideoTracks().length === 0 && stream.getAudioTracks().length > 0)
      session.acceptRemoteAudioStream(snap.attemptId, snap.publisherId, stream);
    else session.acceptRemoteStream(snap.attemptId, snap.publisherId, stream);
  }

  const unsubMedia = opts.sfu.onRemoteMedia?.((ev) => handleRemoteMedia(ev)) ?? (() => {});

  return {
    syncRoomView(view: RoomView): void {
      if (disposed) return;
      latestView = view;
      const o = session.syncRoomView(view);
      if (!o.active || o.role === null || o.attemptId === null) {
        cleanupHostMedia(true);
        return resetSub();
      }
      if (o.role === 'host') {
        resetSub();
        if (view.mode !== 'streaming' && view.spectatorCount <= 0) return cleanupHostMedia(true);
        return ensureHostStreaming(o.attemptId, o.publisherId, view.matchHostSlot);
      }
      cleanupHostMedia(true);
      if (subscribedKey && !subscribedKey.startsWith(`${o.attemptId}:`)) resetSub();
      maybeSubscribeFromView(view);
    },

    async setHostCanvas(canvas: CaptureCanvasLike | null): Promise<void> {
      if (disposed) return;
      hostCanvasOverride = canvas;
      const snap = session.getSnapshot();
      if (snap.role !== 'host' || snap.attemptId === null) return;
      if (!canvas) return cleanupHostMedia(true);
      if (latestView && latestView.mode !== 'streaming' && latestView.spectatorCount <= 0) {
        return cleanupHostMedia(true);
      }
      if (capture) await capture.replaceVideoSource(canvas);
      if (!capture || !boundVideoSender) ensureHostStreaming(snap.attemptId, snap.publisherId, snap.hostSlot);
    },

    async refreshHostAudioTrack(): Promise<void> {
      if (disposed) return;
      const snap = session.getSnapshot();
      if (snap.role !== 'host' || snap.attemptId === null || !capture) return;
      const nextAudio = opts.getAudioTrack?.() ?? null;
      await capture.setAudioTrack(nextAudio);
      if (nextAudio && !boundAudioSender && !publishing)
        publishCapturedTracks(snap.attemptId, snap.publisherId ?? '', snap.hostSlot ?? 0, hostMediaGen);
    },

    handleTransportState(state: StreamTransportState): void {
      if (disposed) return;
      if (state !== 'connected') {
        resetSub();
        resetHostPublish();
      }
      session.handleTransportState(state);
      if (state === 'connected' && latestView) {
        const snap = session.getSnapshot();
        if (snap.role === 'host' && snap.attemptId !== null) {
          if (latestView.mode === 'streaming' || latestView.spectatorCount > 0) {
            ensureHostStreaming(snap.attemptId, snap.publisherId, snap.hostSlot);
          }
        } else if (snap.role === 'stream-guest' || snap.role === 'watcher') maybeSubscribeFromView(latestView);
      }
    },

    sendGuestInput: (input, force) => session.sendGuestInput(input, force),
    tick(): boolean {
      if (disposed) return false;
      maybeRetrySubscribe();
      return session.tick();
    },
    watchInstead: () => session.watchInstead(),

    getSnapshot: (): StreamBinderSnapshot => ({
      session: session.getSnapshot(),
      capturing: capture?.isActive() ?? false,
      publishing,
      hasAudioSender: boundAudioSender !== null,
      subscribedKey,
    }),

    dispose(): void {
      if (disposed) return;
      disposed = true;
      resetSub();
      unsubMedia();
      cleanupHostMedia(true);
      session.dispose();
    },
  };
}
