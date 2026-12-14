import { createAudioGraph, type AudioGraphDocLike, type AudioGraphHandle } from './audio-graph.ts';
import { PLAY_IDS } from './play-ids.ts';

const AUDIO_HEALTH_INTERVAL_MS = 1_000;

export interface PlayAudioDocLike extends AudioGraphDocLike {
  addEventListener(type: string, handler: (ev: Event) => void): void;
  removeEventListener(type: string, handler: (ev: Event) => void): void;
  getElementById(id: string): EventTarget | null;
}

export interface PlayAudioRuntimeOptions {
  readonly doc: PlayAudioDocLike;
  readonly audioSab: SharedArrayBuffer;
  readonly volSlider: HTMLInputElement | null;
  readonly isPlayerActive: () => boolean;
  readonly onToast?: ((message: string, tone: 'warn' | 'info') => void) | undefined;
  readonly healthIntervalMs?: number | undefined;
}

export interface PlayAudioRuntimeHandle {
  ensureStarted(): Promise<number>;
  preloadIfPlayerActive(): void;
  setMuted(muted: boolean): void;
  fadeOut(durationMs?: number): void;
  fadeIn(durationMs?: number): void;
  getAudioState(): string;
  getAudioTrack(): MediaStreamTrack | null;
  dispose(): void;
}

/**
 * Owns the main-thread `AudioGraphHandle`, player-gated gesture preloading (preventing spectator sessions from
 * constructing an iOS silent keep-alive sink), `#v2-audio-volume` binding, and the 1 s health probe interval.
 */
export function mountPlayAudioRuntime(opts: PlayAudioRuntimeOptions): PlayAudioRuntimeHandle {
  const { doc, audioSab, volSlider, isPlayerActive, onToast } = opts;
  const audio: AudioGraphHandle = createAudioGraph(audioSab, { doc, onToast });
  let disposed = false;
  let streamAudioClone: MediaStreamTrack | null = null;
  let streamAudioSource: MediaStreamTrack | null = null;
  const detach: Array<() => void> = [];

  const listen = (
    target: Pick<EventTarget, 'addEventListener' | 'removeEventListener'>,
    type: string,
    handler: (ev: Event) => void,
  ): void => {
    target.addEventListener(type, handler);
    detach.push(() => target.removeEventListener(type, handler));
  };

  const getAudioState = (): string => (typeof audio.getState === 'function' ? audio.getState() : 'none');

  const preloadIfPlayerActive = (): void => {
    if (disposed || !isPlayerActive()) return;
    if (typeof audio.preloadOnGesture === 'function') audio.preloadOnGesture();
    else audio.resumeOnGesture();
  };

  const onDocGesture = (): void => {
    if (disposed || !isPlayerActive()) return;
    const state = getAudioState();
    if (state === 'none' || state === 'suspended' || state === 'interrupted') {
      preloadIfPlayerActive();
    }
  };

  if (volSlider) listen(volSlider, 'input', () => audio.setVolume(Number(volSlider.value)));
  for (const type of ['touchstart', 'pointerdown', 'keydown'] as const) {
    listen(doc, type, onDocGesture);
  }
  const gestureEl = doc.getElementById(PLAY_IDS.gesturePrompt);
  if (gestureEl) {
    listen(gestureEl, 'click', preloadIfPlayerActive);
    listen(gestureEl, 'keydown', (ev) => {
      if ('key' in ev && (ev.key === 'Enter' || ev.key === ' ')) preloadIfPlayerActive();
    });
  }

  const healthTimer = globalThis.setInterval(() => {
    if (!disposed && typeof audio.checkHealth === 'function') audio.checkHealth();
  }, opts.healthIntervalMs ?? AUDIO_HEALTH_INTERVAL_MS);
  if (typeof healthTimer === 'object' && healthTimer !== null && typeof healthTimer.unref === 'function') {
    healthTimer.unref();
  }

  return {
    ensureStarted: () => audio.ensureStarted(),
    preloadIfPlayerActive,
    setMuted: (muted: boolean) => audio.setMuted(muted),
    fadeOut: (durationMs?: number) => audio.fadeOut?.(durationMs),
    fadeIn: (durationMs?: number) => audio.fadeIn?.(durationMs),
    getAudioState,
    getAudioTrack(): MediaStreamTrack | null {
      const raw = audio.getStreamTrack();
      if (!raw || raw.readyState === 'ended') return null;
      if (streamAudioSource === raw && streamAudioClone?.readyState === 'live') return streamAudioClone;
      streamAudioSource = raw;
      streamAudioClone = typeof raw.clone === 'function' ? raw.clone() : raw;
      return streamAudioClone;
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      globalThis.clearInterval(healthTimer);
      for (const off of detach.splice(0)) off();
      if (streamAudioClone && typeof streamAudioClone.stop === 'function') streamAudioClone.stop();
      [streamAudioClone, streamAudioSource] = [null, null];
      audio.dispose();
    },
  };
}
