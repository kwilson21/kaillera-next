const FALLBACK_SAMPLE_RATE = 48000;
const FADE_CURVE_POINTS = 16;
const DEFAULT_FADE_MS = 30;

function buildHalfCosineCurve(from: number, to: number): Float32Array<ArrayBuffer> {
  const curve = new Float32Array(FADE_CURVE_POINTS);
  for (let i = 0; i < FADE_CURVE_POINTS; i += 1) {
    const t = i / (FADE_CURVE_POINTS - 1);
    const w = 0.5 * (1 - Math.cos(Math.PI * t));
    curve[i] = from + (to - from) * w;
  }
  return curve;
}

export interface KeepAliveAudioLike {
  playsInline?: boolean | undefined;
  srcObject: MediaProvider | null;
  play?(): Promise<void>;
  pause?(): void;
  setAttribute?(name: string, value: string): void;
}
export type AudioGraphDocLike = {
  readonly hidden?: boolean | undefined;
  createElement?(tag: 'audio'): KeepAliveAudioLike;
};

export interface AudioGraphOptions {
  readonly doc?: AudioGraphDocLike | undefined;
  readonly onToast?: ((msg: string, tone: 'warn' | 'info') => void) | undefined;
  readonly nowMs?: (() => number) | undefined;
}

export interface AudioGraphHandle {
  /** Lazily creates the AudioContext + SAB AudioWorklet and returns its sample rate (48000 if unsupported). */
  ensureStarted(): Promise<number>;
  /** Synchronously creates and unlocks the AudioContext + iOS silent keep-alive sink inside a user gesture. */
  preloadOnGesture(): void;
  setMuted(muted: boolean): void;
  setVolume(volume: number): void;
  /** Smooth half-cosine fade to silence (used around paused resyncs to avoid clicks/pops). */
  fadeOut(durationMs?: number): void;
  /** Smooth half-cosine fade back to current volume (respects `muted`). */
  fadeIn(durationMs?: number): void;
  /** Resume a context the browser suspended before the first user gesture. */
  resumeOnGesture(): void;
  /** Current AudioContext state (`'none'` before creation or after close/dispose). */
  getState(): string;
  /** Periodic health check: suspended-audio toast and `currentTime`-stall zombie recovery. */
  checkHealth(nowMs?: number): void;
  /** Host-authority streaming tee (null before start, after dispose, or if browser lacks MediaStreamAudioDestinationNode). */
  getMediaStream(): MediaStream | null;
  /** Primary audio track from the streaming tee, or null when unavailable. */
  getStreamTrack(): MediaStreamTrack | null;
  dispose(): void;
}

type KeepAlive = { stop: () => void };
const isSuspendedState = (s: string): boolean => s === 'suspended' || s === 'interrupted';
const isKeepAliveAudio = (el: unknown): el is KeepAliveAudioLike =>
  typeof el === 'object' && el !== null && 'srcObject' in el;
const quiet = (fn: () => void): void => {
  try {
    fn();
  } catch {
    /* ignore */
  }
};

/** Main-thread half of v2 audio: SAB ring -> `AudioWorkletNode` -> gain -> destination (+ pre-gain `streamDest` tee). */
export function createAudioGraph(audioSab: SharedArrayBuffer | null, opts?: AudioGraphOptions): AudioGraphHandle {
  let ctx: AudioContext | null = null;
  let gain: GainNode | null = null;
  let workletNode: AudioWorkletNode | null = null;
  let streamDest: MediaStreamAudioDestinationNode | null = null;
  let creating: Promise<AudioContext> | null = null;
  let keepAlive: KeepAlive | null = null;
  let [disposed, muted, fadedOut, volume] = [false, false, false, 0.8];
  let lastProbeWallMs: number | null = null;
  let lastZombieRecoveryMs = Number.NEGATIVE_INFINITY;
  let [suspendedToastShown, zombieRecovering, lastProbeCtxTime, zombieAttempts] = [false, false, 0, 0];

  const applyGain = (): void => {
    if (!gain) return;
    const param = gain.gain;
    if (ctx && typeof param.cancelScheduledValues === 'function') {
      quiet(() => param.cancelScheduledValues(ctx!.currentTime));
    }
    param.value = muted || fadedOut ? 0 : volume;
  };

  const rampGain = (target: number, durationMs: number): void => {
    if (disposed || !gain) return;
    const param = gain.gain;
    const durSec = Number.isFinite(durationMs) && durationMs > 0 ? durationMs / 1000 : DEFAULT_FADE_MS / 1000;
    const from = Number.isFinite(param.value) ? param.value : target;
    if (ctx && typeof param.setValueCurveAtTime === 'function') {
      const now = Number.isFinite(ctx.currentTime) ? ctx.currentTime : 0;
      try {
        param.cancelScheduledValues?.(now);
        param.setValueCurveAtTime(buildHalfCosineCurve(from, target), now, durSec);
        return;
      } catch {
        // Fall back to direct gain assignment if a browser rejects overlapping curves.
      }
    }
    param.value = target;
  };

  const closeQuietly = (context: AudioContext): void => void context.close().catch(() => {});
  const resetRefs = (target: AudioContext | null): void =>
    void [
      (!target || ctx === target) && (ctx = null),
      ([gain, workletNode, streamDest, creating, fadedOut] = [null, null, null, null, false]),
    ];
  const stopKeepAlive = (): void => void [keepAlive?.stop(), (keepAlive = null)];

  const mountKeepAlive = (context: AudioContext): void => {
    if (keepAlive || typeof context.createMediaStreamDestination !== 'function') return;
    const dest = context.createMediaStreamDestination();
    const kGain = typeof context.createGain === 'function' ? context.createGain() : null;
    const osc = typeof context.createOscillator === 'function' ? context.createOscillator() : null;
    if (kGain && osc) void [(kGain.gain.value = 0), osc.connect(kGain), kGain.connect(dest), osc.start()];
    const raw: unknown = (opts?.doc ?? (typeof document !== 'undefined' ? document : undefined))?.createElement?.(
      'audio',
    );
    const audio = isKeepAliveAudio(raw) ? raw : null;
    if (audio)
      void [
        (audio.playsInline = true),
        audio.setAttribute?.('playsinline', ''),
        (audio.srcObject = dest.stream),
        audio.play?.().catch(() => {}),
      ];
    keepAlive = {
      stop: () => {
        quiet(() => osc?.stop?.());
        quiet(() => osc?.disconnect?.());
        quiet(() => kGain?.disconnect?.());
        quiet(() => dest.disconnect());
        quiet(() => audio?.pause?.());
        for (const t of dest.stream.getAudioTracks()) t.stop?.();
        if (audio) audio.srcObject = null;
      },
    };
  };
  const maybeToastSuspended = (t: AudioContext): void => {
    if (isSuspendedState(t.state) && !opts?.doc?.hidden && !suspendedToastShown) {
      suspendedToastShown = true;
      opts?.onToast?.('Audio blocked — tap anywhere to enable sound', 'warn');
    }
  };
  const resumeCtx = (t: AudioContext): void => {
    if (isSuspendedState(t.state)) {
      void t
        .resume()
        .then(() => void (ctx === t && t.state === 'running' && (suspendedToastShown = false)))
        .catch(() => {});
    } else if (t.state === 'running') suspendedToastShown = false;
  };
  const ensureContext = (): AudioContext => {
    if (ctx && ctx.state !== 'closed') return ctx;
    if (ctx) void [stopKeepAlive(), resetRefs(ctx)];
    return (ctx = new AudioContext({ latencyHint: 'interactive' }));
  };
  const attachWorklet = async (target: AudioContext): Promise<AudioContext> => {
    try {
      await target.audioWorklet.addModule('/audio/sab-worklet-processor.js');
      if (disposed || ctx !== target) throw new Error('audio graph disposed');
      const node = new AudioWorkletNode(target, 'kn-sab-audio-processor', {
        numberOfInputs: 0,
        numberOfOutputs: 1,
        outputChannelCount: [2],
        processorOptions: { sab: audioSab, targetFillFrames: 2048 },
      });
      const gainNode = target.createGain();
      node.connect(gainNode);
      gainNode.connect(target.destination);
      const destNode =
        typeof target.createMediaStreamDestination === 'function' ? target.createMediaStreamDestination() : null;
      if (destNode) node.connect(destNode);
      [gain, workletNode, streamDest] = [gainNode, node, destNode];
    } catch (err) {
      stopKeepAlive();
      closeQuietly(target); // a half-built context must not keep running (and leak once per later boot)
      resetRefs(target);
      throw err;
    }
    applyGain();
    return target;
  };

  return {
    preloadOnGesture(): void {
      if (disposed || typeof AudioContext !== 'function') return;
      const hadActive = Boolean(ctx && ctx.state !== 'closed');
      const active = ensureContext();
      resumeCtx(active);
      if (!hadActive) mountKeepAlive(active);
    },
    async ensureStarted(): Promise<number> {
      if (disposed || typeof AudioContext !== 'function') return FALLBACK_SAMPLE_RATE;
      const active = ensureContext();
      if (!workletNode) {
        creating ??= attachWorklet(active);
        try {
          await creating;
        } catch (err) {
          creating = null;
          throw err;
        }
      }
      const current = ctx;
      if (!current || disposed) return FALLBACK_SAMPLE_RATE;
      if (fadedOut) {
        fadedOut = false;
        applyGain();
      }
      // Never await resume(): while autoplay is blocked it stays pending until a user gesture (AGENTS.md:24).
      resumeCtx(current);
      maybeToastSuspended(current);
      return current.sampleRate;
    },
    setMuted(next: boolean): void {
      muted = next;
      applyGain();
    },
    setVolume(next: number): void {
      if (!Number.isFinite(next)) return;
      volume = Math.max(0, Math.min(1, next));
      applyGain();
    },
    fadeOut(durationMs = DEFAULT_FADE_MS): void {
      if (disposed) return;
      fadedOut = true;
      rampGain(0, durationMs);
    },
    fadeIn(durationMs = DEFAULT_FADE_MS): void {
      if (disposed) return;
      fadedOut = false;
      if (durationMs === 0) {
        applyGain();
        return;
      }
      rampGain(muted ? 0 : volume, durationMs);
    },
    resumeOnGesture: (): void =>
      void (!disposed && ctx && (([zombieRecovering, zombieAttempts] = [false, 0]), resumeCtx(ctx))),
    getState: () => (disposed || !ctx || ctx.state === 'closed' ? 'none' : ctx.state),
    checkHealth(nowMs = opts?.nowMs?.() ?? Date.now()): void {
      if (disposed || !ctx || ctx.state === 'closed') return;
      if (opts?.doc && opts.doc.hidden) return void (lastProbeWallMs = null);
      if (ctx.state !== 'running') return void [(lastProbeWallMs = null), maybeToastSuspended(ctx)];
      if (lastProbeWallMs === null) return void ([lastProbeWallMs, lastProbeCtxTime] = [nowMs, ctx.currentTime]);
      const wallDelta = (nowMs - lastProbeWallMs) / 1000;
      if (wallDelta < 1.0) return;
      const ctxDelta = ctx.currentTime - lastProbeCtxTime;
      [lastProbeWallMs, lastProbeCtxTime] = [nowMs, ctx.currentTime];
      if (ctxDelta >= wallDelta * 0.5) return void ([zombieAttempts, suspendedToastShown] = [0, false]);
      if (!zombieRecovering && zombieAttempts < 3 && nowMs - lastZombieRecoveryMs >= 2_000) {
        [lastZombieRecoveryMs, zombieAttempts, zombieRecovering] = [nowMs, zombieAttempts + 1, true];
        const t = ctx;
        if (typeof t.suspend === 'function')
          void t
            .suspend()
            .then(() => (ctx === t && !disposed ? t.resume() : undefined))
            .catch(() => {})
            .finally(() => void (zombieRecovering = false));
        else zombieRecovering = false;
        if (zombieAttempts >= 3 && !suspendedToastShown) {
          suspendedToastShown = true;
          opts?.onToast?.('Audio interrupted — tap anywhere to restart sound', 'warn');
        }
      }
    },
    getMediaStream(): MediaStream | null {
      return disposed ? null : (streamDest?.stream ?? null);
    },
    getStreamTrack(): MediaStreamTrack | null {
      if (disposed || !streamDest) return null;
      return streamDest.stream.getAudioTracks()[0] ?? null;
    },
    dispose(): void {
      disposed = true; // an in-flight attachWorklet() sees this after its await and closes its own context
      stopKeepAlive();
      quiet(() => workletNode?.disconnect());
      quiet(() => streamDest?.disconnect());
      for (const track of streamDest?.stream.getAudioTracks() ?? []) track.stop?.();
      if (ctx) closeQuietly(ctx);
      resetRefs(ctx);
      [lastProbeWallMs, zombieRecovering, zombieAttempts] = [null, false, 0];
    },
  };
}
