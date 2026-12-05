const FALLBACK_SAMPLE_RATE = 48000;

export interface AudioGraphHandle {
  /** Lazily creates the AudioContext + SAB AudioWorklet and returns its sample rate (48000 if unsupported). */
  ensureStarted(): Promise<number>;
  setMuted(muted: boolean): void;
  setVolume(volume: number): void;
  /** Resume a context the browser suspended before the first user gesture. */
  resumeOnGesture(): void;
  dispose(): void;
}

/**
 * Main-thread half of the v2 audio path: SAB ring -> `AudioWorkletNode` -> gain -> destination.
 * The graph is created once per page and survives engine reboots (the SAB is shared across Workers).
 */
export function createAudioGraph(audioSab: SharedArrayBuffer): AudioGraphHandle {
  let ctx: AudioContext | null = null;
  let gain: GainNode | null = null;
  let creating: Promise<AudioContext> | null = null;
  let disposed = false;
  let muted = false;
  let volume = 0.8;

  const applyGain = (): void => {
    if (gain) gain.gain.value = muted ? 0 : volume;
  };

  const closeQuietly = (context: AudioContext): void => {
    void context.close().catch(() => {
      // Ignore already-closed AudioContext errors.
    });
  };

  const create = async (): Promise<AudioContext> => {
    const created = new AudioContext({ latencyHint: 'interactive' });
    try {
      await created.audioWorklet.addModule('/audio/sab-worklet-processor.js');
      if (disposed) throw new Error('audio graph disposed');
      const node = new AudioWorkletNode(created, 'kn-sab-audio-processor', {
        numberOfInputs: 0,
        numberOfOutputs: 1,
        outputChannelCount: [2],
        processorOptions: { sab: audioSab, targetFillFrames: 2048 },
      });
      const gainNode = created.createGain();
      node.connect(gainNode);
      gainNode.connect(created.destination);
      ctx = created;
      gain = gainNode;
    } catch (err) {
      closeQuietly(created); // a half-built context must not keep running (and leak once per later boot)
      throw err;
    }
    applyGain();
    return created;
  };

  return {
    async ensureStarted(): Promise<number> {
      if (disposed || typeof AudioContext !== 'function') return FALLBACK_SAMPLE_RATE;
      if (!ctx) {
        // Concurrent boots share one creation so a second AudioContext is never leaked.
        creating ??= create();
        try {
          await creating;
        } catch (err) {
          creating = null;
          throw err;
        }
      }
      const active = ctx; // dispose() may null `ctx` while `resume()` is pending
      if (!active) return FALLBACK_SAMPLE_RATE;
      if (active.state === 'suspended') {
        // Never await this: while autoplay is blocked `resume()` stays pending until a user gesture, which would hold
        // the boot (and the video) hostage with no deadline (AGENTS.md:24). The context's `sampleRate` is fixed at
        // construction, so the rate handed to the Worker still matches it; `resumeOnGesture()` starts the sound.
        active.resume().catch(() => {
          // A closed context rejects; the next gesture retries.
        });
      }
      return active.sampleRate;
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
    resumeOnGesture(): void {
      if (ctx && ctx.state === 'suspended') void ctx.resume();
    },
    dispose(): void {
      disposed = true; // an in-flight create() sees this after its await and closes its own context
      if (ctx) closeQuietly(ctx);
      ctx = null;
      gain = null;
      creating = null;
    },
  };
}
