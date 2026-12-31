import type { RoomView } from '../../shared/protocol/room-schemas.ts';
import type { NativePause } from '../../shared/roms/native-pause.ts';
import type { GameplayQualitySummary } from '../netcode/gameplay-quality.ts';
import type { MatchRecoveryPhase } from './notices-model.ts';
import type { PrimaryScreen, ShellDialog, ShellEvent, ShellMode, ShellOverlay } from './shell-machine.ts';

/** Ordered dispatch phases for RoomView fan-out across play-room subsystems. */
export const ROOM_VIEW_PHASES = ['state', 'net', 'ui', 'side-effect'] as const;
export type RoomViewPhase = (typeof ROOM_VIEW_PHASES)[number];
export type RoomViewListener = (view: RoomView) => void;

export interface PlayRoomHubStats {
  readonly fps: number;
  readonly frame: number;
  readonly rollbacks: number;
  readonly predictions?: number | undefined;
  readonly gameplayQuality?: GameplayQualitySummary | undefined;
}

/** Outbound callback surface consumed by `createShellBinder` when bound to a `PlayRoomHub`. */
export interface PlayRoomShellHub {
  readonly onScreenChange?: ((screen: PrimaryScreen, inLobby: boolean) => void) | undefined;
  readonly onHostControlsRender?: ((hostShown: boolean, mode: ShellMode, authoritative: boolean) => void) | undefined;
  readonly onDialogChange?: ((dialog: ShellDialog) => void) | undefined;
  readonly onOverlayChange?: ((overlay: ShellOverlay) => void) | undefined;
  readonly onRemapOverlayClosed?: (() => void) | undefined;
  readonly onGestureAck?: (() => void) | undefined;
  readonly onGestureAudioUnlock?: (() => void) | undefined;
  readonly getAudioState?: (() => string) | undefined;
  readonly onWatchInstead?: (() => void) | undefined;
  readonly onEndMatch?: (() => void) | undefined;
  readonly onLeave?: (() => void) | undefined;
}

/** Typed event sink emitted by `mountLiveEmulator` into `PlayRoomHub`. */
export interface PlayRoomEmulatorHub {
  shellEvent(event: ShellEvent): void;
  ownRomHashed(hashed: boolean): void;
  previewToggle(overlayOpen: boolean): void;
  bootRejected(attemptId: number | null): void;
  bootRetry(attemptId: number | null): void;
  romLoadTimeout(): void;
  coreReady(): void;
  streamingGuest(attemptId: number, localSlot: number, hostSlot: number): void;
  returnToLobby(): void;
  resyncCompleted(frame: number, gen: number): void;
  resyncPhaseChange(phase: MatchRecoveryPhase | null): void;
  nativePauseChange(pause: NativePause | null): void;
  stats(stats: PlayRoomHubStats): void;
  toast(message: string, tone?: 'warn' | 'info'): void;
  canvasReplaced(canvas: HTMLCanvasElement): void;
}

/** Optional `LiveEmulatorOptions` callback shape derived directly from `PlayRoomEmulatorHub`. */
export type EmulatorHubOptionSource = { readonly hub?: PlayRoomEmulatorHub | undefined } & {
  readonly [K in keyof PlayRoomEmulatorHub as `on${Capitalize<K>}`]?: PlayRoomEmulatorHub[K] | undefined;
};

export interface PlayRoomHub {
  readonly shell: PlayRoomShellHub;
  readonly emulator: PlayRoomEmulatorHub;
  emulatorMountProps(): {
    readonly hub: PlayRoomEmulatorHub;
    readonly onShellEvent: PlayRoomEmulatorHub['shellEvent'];
    readonly onOwnRomHashed: PlayRoomEmulatorHub['ownRomHashed'];
    readonly onReturnToLobby: PlayRoomEmulatorHub['returnToLobby'];
  };
  emulatorObsHooks(): {
    readonly onCoreReady: PlayRoomEmulatorHub['coreReady'];
    readonly onResyncCompleted: () => void;
    readonly onBootRejected: PlayRoomEmulatorHub['bootRejected'];
    readonly onStats: PlayRoomEmulatorHub['stats'];
  };
  onRoomView(phase: RoomViewPhase, listener: RoomViewListener): () => void;
  bindRoomViews(phases: Readonly<Record<RoomViewPhase, RoomViewListener>>): () => void;
  dispatchRoomView(view: RoomView): void;
  bindShellHub(handlers: PlayRoomShellHub): void;
  bindEmulatorHub(handlers: Partial<PlayRoomEmulatorHub>): void;
  dispose(): void;
}

/** Disposes each present resource in order. */
export function disposeAll(items: ReadonlyArray<{ dispose(): void } | null | undefined>): void {
  for (const item of items) item?.dispose();
}

/** Runs `syncRoomView(view)` across each present target in order. */
export function syncRoomViewAll(
  view: RoomView,
  ...targets: ReadonlyArray<{ syncRoomView(v: RoomView): void } | null | undefined>
): void {
  for (const target of targets) target?.syncRoomView(view);
}

/** Transitions a shell state machine into `playing` once a stream becomes ready. */
export function syncStreamReady(
  shell: { getState(): { readonly screen: PrimaryScreen }; dispatch(event: ShellEvent): void } | null,
): void {
  if (!shell) return;
  if (shell.getState().screen === 'lobby') shell.dispatch({ type: 'MATCH_STARTED' });
  if (shell.getState().screen !== 'playing') shell.dispatch({ type: 'CORE_READY' });
}

/** Merges direct `ShellBinderOptions` callbacks with an optional `PlayRoomShellHub`, preserving `undefined`. */
export const resolveShellHub = (
  opts: PlayRoomShellHub & { readonly hub?: PlayRoomShellHub | undefined },
): PlayRoomShellHub => {
  const h = opts.hub;
  return h
    ? {
        onScreenChange: opts.onScreenChange ?? h.onScreenChange,
        onHostControlsRender: opts.onHostControlsRender ?? h.onHostControlsRender,
        onDialogChange: opts.onDialogChange ?? h.onDialogChange,
        onOverlayChange: opts.onOverlayChange ?? h.onOverlayChange,
        onRemapOverlayClosed: opts.onRemapOverlayClosed ?? h.onRemapOverlayClosed,
        onGestureAck: opts.onGestureAck ?? h.onGestureAck,
        onGestureAudioUnlock: opts.onGestureAudioUnlock ?? h.onGestureAudioUnlock,
        getAudioState: opts.getAudioState ?? h.getAudioState,
        onWatchInstead: opts.onWatchInstead ?? h.onWatchInstead,
        onEndMatch: opts.onEndMatch ?? h.onEndMatch,
        onLeave: opts.onLeave ?? h.onLeave,
      }
    : opts;
};

/** Creates a typed shell callback bridge that delegates dynamically to `getHub()`. */
function forwardShellHub(getHub: () => PlayRoomShellHub): PlayRoomShellHub {
  return {
    onScreenChange: (s, l) => getHub().onScreenChange?.(s, l),
    onHostControlsRender: (h, m, a) => getHub().onHostControlsRender?.(h, m, a),
    onDialogChange: (d) => getHub().onDialogChange?.(d),
    onOverlayChange: (o) => getHub().onOverlayChange?.(o),
    onRemapOverlayClosed: () => getHub().onRemapOverlayClosed?.(),
    onGestureAck: () => getHub().onGestureAck?.(),
    onGestureAudioUnlock: () => getHub().onGestureAudioUnlock?.(),
    getAudioState: () => getHub().getAudioState?.() ?? 'none',
    onWatchInstead: () => getHub().onWatchInstead?.(),
    onEndMatch: () => getHub().onEndMatch?.(),
    onLeave: () => getHub().onLeave?.(),
  };
}

function forwardEmulatorHub(
  getHub: () => Partial<PlayRoomEmulatorHub> | undefined,
  opts?: EmulatorHubOptionSource,
): PlayRoomEmulatorHub {
  return {
    shellEvent: (e) => (opts?.onShellEvent ?? getHub()?.shellEvent)?.(e),
    ownRomHashed: (ok) => (opts?.onOwnRomHashed ?? getHub()?.ownRomHashed)?.(ok),
    previewToggle: (open) => (opts?.onPreviewToggle ?? getHub()?.previewToggle)?.(open),
    bootRejected: (id) => (opts?.onBootRejected ?? getHub()?.bootRejected)?.(id),
    bootRetry: (id) => (opts?.onBootRetry ?? getHub()?.bootRetry)?.(id),
    romLoadTimeout: () => (opts?.onRomLoadTimeout ?? getHub()?.romLoadTimeout)?.(),
    coreReady: () => (opts?.onCoreReady ?? getHub()?.coreReady)?.(),
    streamingGuest: (a, l, s) => (opts?.onStreamingGuest ?? getHub()?.streamingGuest)?.(a, l, s),
    returnToLobby: () => (opts?.onReturnToLobby ?? getHub()?.returnToLobby)?.(),
    resyncCompleted: (f, g) => (opts?.onResyncCompleted ?? getHub()?.resyncCompleted)?.(f, g),
    resyncPhaseChange: (p) => (opts?.onResyncPhaseChange ?? getHub()?.resyncPhaseChange)?.(p),
    nativePauseChange: (p) => (opts?.onNativePauseChange ?? getHub()?.nativePauseChange)?.(p),
    stats: (s) => (opts?.onStats ?? getHub()?.stats)?.(s),
    toast: (m, t) => (opts?.onToast ?? getHub()?.toast)?.(m, t),
    canvasReplaced: (c) => (opts?.onCanvasReplaced ?? getHub()?.canvasReplaced)?.(c),
  };
}

/** Merges direct `LiveEmulatorOptions` callbacks with an optional `PlayRoomEmulatorHub`. */
export const resolveEmulatorHub = (opts: EmulatorHubOptionSource): PlayRoomEmulatorHub =>
  forwardEmulatorHub(() => opts.hub, opts);

/** Creates a typed in-room hub coordinating ordered RoomView phases, shell callbacks, and emulator events. */
export function createPlayRoomHub(): PlayRoomHub {
  const listeners: Record<RoomViewPhase, RoomViewListener[]> = { state: [], net: [], ui: [], 'side-effect': [] };
  let shellTarget: PlayRoomShellHub = {};
  let emulatorTarget: Partial<PlayRoomEmulatorHub> = {};
  const shell = forwardShellHub(() => shellTarget);
  const emulator = forwardEmulatorHub(() => emulatorTarget);
  return {
    shell,
    emulator,
    emulatorMountProps: () => ({
      hub: emulator,
      onShellEvent: emulator.shellEvent,
      onOwnRomHashed: emulator.ownRomHashed,
      onReturnToLobby: emulator.returnToLobby,
    }),
    emulatorObsHooks: () => ({
      onCoreReady: emulator.coreReady,
      onResyncCompleted: () => emulator.resyncCompleted(0, 0),
      onBootRejected: emulator.bootRejected,
      onStats: emulator.stats,
    }),
    onRoomView(phase, listener) {
      const bucket = listeners[phase];
      bucket.push(listener);
      return () => {
        const idx = bucket.indexOf(listener);
        if (idx >= 0) bucket.splice(idx, 1);
      };
    },
    bindRoomViews(phases) {
      const offs = ROOM_VIEW_PHASES.map((phase) => this.onRoomView(phase, phases[phase]));
      return () => {
        for (const off of offs) off();
      };
    },
    dispatchRoomView(view) {
      for (const phase of ROOM_VIEW_PHASES) {
        for (const listener of listeners[phase]) listener(view);
      }
    },
    bindShellHub: (handlers) => void (shellTarget = handlers),
    bindEmulatorHub: (handlers) => void (emulatorTarget = handlers),
    dispose() {
      for (const phase of ROOM_VIEW_PHASES) listeners[phase].length = 0;
      shellTarget = {};
      emulatorTarget = {};
    },
  };
}
