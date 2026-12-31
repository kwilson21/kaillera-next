import type { ControlMessage } from '../../shared/protocol/control-schemas.ts';
import type { RoomView } from '../../shared/protocol/room-schemas.ts';
import type { NativePause } from '../../shared/roms/native-pause.ts';
import type { GameplayQualitySummary } from '../netcode/gameplay-quality.ts';
import type { EngineBootInfo } from './engine-session.ts';
import type { MatchRecoveryPhase } from './notices-model.ts';
import type { PlaySessionController } from './session-controller.ts';
import type { SealFrontierDeps } from './seal-sync.ts';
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

/** Builds a stable comparison key for room seats and active SFU peers. */
export function buildRoomPeerKey(view: RoomView, excludeSlot: number | null = null): string {
  const seats = view.seats
    .map((s) => (s.slot === excludeSlot ? '' : `${s.slot}:${s.connected ? s.seatGeneration : -1}`))
    .join(',');
  return `${seats}|${(view.sfuPeers ?? []).map((p) => `${p.slot}:${p.sessionId}`).join(',')}`;
}

/** True when `slot` holds a seat in the active room attempt. */
export function isSeatInAttempt(view: RoomView | null, slot: number | null): boolean {
  return Boolean(view && slot !== null && (view.attemptSlots?.includes(slot) ?? view.seats[slot]?.pid != null));
}

export interface PlayRole {
  readonly isHost: boolean;
  readonly isSpectator: boolean;
}

/** Resolves host/spectator library role flags for the local player. */
export function resolvePlayRole(
  soloRequested: boolean,
  view: RoomView | null,
  slot: number | null,
  isRoomHost: (v: RoomView, s: number | null) => boolean,
): PlayRole {
  if (soloRequested) return { isHost: true, isSpectator: false };
  return view && slot === null
    ? { isHost: false, isSpectator: true }
    : { isHost: !view || (slot !== null && isRoomHost(view, slot)), isSpectator: false };
}

export interface ListenerBag {
  listen(target: EventTarget, type: string, fn: (ev: Event) => void): void;
  dispose(): void;
}

/** Tracks DOM event listeners for ordered teardown. */
export function createListenerBag(): ListenerBag {
  const detach: Array<() => void> = [];
  return {
    listen(target, type, fn) {
      target.addEventListener(type, fn);
      detach.push(() => target.removeEventListener(type, fn));
    },
    dispose() {
      for (const off of detach.splice(0)) off();
    },
  };
}

/** Propagates a shell screen transition across notices, chrome, and gamepad UI in order. */
export function syncShellScreen(
  notices: { placeNotices(inLobby: boolean): void },
  feedback: { syncVisibility(): void } | null | undefined,
  chrome: { syncScreen(screen: PrimaryScreen): void } | null | undefined,
  gamepad: { vgpRuntime: { syncScreen(playing: boolean, spectator: boolean): void }; sync(): void } | null | undefined,
  screen: PrimaryScreen,
  inLobby: boolean,
  isSpectator: boolean,
): void {
  notices.placeNotices(inLobby);
  feedback?.syncVisibility();
  chrome?.syncScreen(screen);
  gamepad?.vgpRuntime.syncScreen(screen === 'playing', isSpectator);
  gamepad?.sync();
}

/** Handles ordered side effects when the active host canvas element is replaced. */
export function applyHostCanvasReplaced(
  canvas: HTMLCanvasElement,
  viewport: { refresh(): void } | null,
  streaming: { onHostCanvasReplaced(c: HTMLCanvasElement): void } | null,
): void {
  viewport?.refresh();
  streaming?.onHostCanvasReplaced(canvas);
}

/** Syncs a live-emulator ROM load across host sharing, diagnostics, and match-save state. */
export function applyHostRomLoaded<T>(
  record: T,
  hostRomSync: { noteLocalRom(r: T): void },
  diagnostics: { setHostRom(r: T): void },
  matchSave: { onRomLoaded(r: T): void },
): void {
  hostRomSync.noteLocalRom(record);
  diagnostics.setHostRom(record);
  matchSave.onRomLoaded(record);
}

/** Closes the active WebSocket and session controller after tearing down active runtimes. */
export function cleanupPlayConnection(
  disposeActive: () => void,
  wsClient: { close(): void } | null,
  controller: { close(): void } | null,
): void {
  disposeActive();
  wsClient?.close();
  controller?.close();
}

/** Runs `onTransportConnected` after updating streaming transport state. */
export function handleSfuConnected(
  streaming: { handleTransportState(state: 'connected' | 'disconnected'): void } | null,
  diagnostics: { onTransportConnected(): void } | null,
): void {
  streaming?.handleTransportState('connected');
  diagnostics?.onTransportConnected();
}

/** Runs SFU error recovery after updating streaming transport state. */
export function handleSfuError(
  streaming: { handleTransportState(state: 'connected' | 'disconnected'): void } | null,
  onSfuError: (message: string) => void,
  message: string,
): void {
  streaming?.handleTransportState('disconnected');
  onSfuError(message);
}

type Sync = { syncRoomView(v: RoomView): void } | null | undefined;
type Stat = { syncStats(s: PlayRoomHubStats): void } | null | undefined;
type Ctrl = PlaySessionController;
type Rom = { onRoomView(v: RoomView): void };
type NB = { playTp: Sync; save: Sync; coord: { syncRoomView(v: RoomView, p: string): void }; rom: Rom };
type Grd = { clearWsReconnectTimer(): void; syncOwnerGrace(x: RoomView): void };
type Pad = { vgpRuntime: { syncSpectator(s: boolean): void }; sync(): void } | null | undefined;
type S6 = { syncRoomMeta(x: RoomView): void } | null | undefined;
type Tp = { syncRemotePeers(p: NonNullable<RoomView['sfuPeers']>): Promise<void> | void };
type Save = { getLastSnapshotFrame(): number | null; clearSavedMatch(): void; onStats(f: number): void };
type Emu = { queryFrontier(s: number, a: number): Promise<number | null>; applyRoomView(x: RoomView): void } | null;
type Obs = { syncRoomView(x: RoomView): void; onEndMatch(): void };
type Fb = { readonly getHighestContiguousFrame?: SealFrontierDeps['getFallbackFrontier'] };
type Hints = { readonly deviceType?: string | undefined; inputType?: string };
type Ws = { sendInputType(t: 'gamepad' | 'keyboard'): void };
type Chr = { noteLocalEndMatch(): void } | null | undefined;
type Req = SealFrontierDeps['req'];
type SealFn = (d: SealFrontierDeps) => Promise<number>;

export const formatRunningLabel = (info: EngineBootInfo | null, bits: (m: number) => number): string => {
  if (!info) return 'Running';
  const p = bits(info.activeSlotMask);
  return `Running ${info.rom.name} (${p === 1 ? 'Solo 0f' : `${p}P ${info.mode === 'lockstep' ? 'Classic' : 'Rollback'} ${info.delayFrames}f`})`;
};
export const applyNativePauseControl = (
  m: ControlMessage,
  f: number,
  c: Ctrl,
  set: (p: NativePause | null) => void,
): void => {
  const v = m.type === 'native-pause' ? c.getLatestView() : null;
  if (m.type !== 'native-pause' || !v || v.state !== 'playing' || v.mode !== 'streaming') return;
  if (m.attemptId === v.attemptId && f === v.matchHostSlot && c.getLocalSlot() !== v.matchHostSlot) set(m.pause);
};
export const sealFrontier = (req: Req, res: SealFn, emu: Emu, fb: Fb, sv: Save, c: Ctrl | null): void => {
  void res({
    req,
    queryLiveFrontier: emu ? (s, a) => emu.queryFrontier(s, a) : null,
    getFallbackFrontier: fb.getHighestContiguousFrame,
    getSnapshotFrame: () => sv.getLastSnapshotFrame(),
    reportSeal: (a, d, f) => c?.reportDepartedSlotSeal(a, d, f),
  });
};
export const syncPlayState = (v: RoomView, g: Grd, vm: { applyRoomView(x: RoomView): void } | null, obs: Obs): void => {
  g.clearWsReconnectTimer();
  g.syncOwnerGrace(v);
  vm?.applyRoomView(v);
  obs.syncRoomView(v);
};
export const syncPlayNet = (v: RoomView, pid: string, b: NB, emu: Emu, st: Sync): void => {
  syncRoomViewAll(v, b.playTp, b.save);
  b.coord.syncRoomView(v, pid);
  b.rom.onRoomView(v);
  emu?.applyRoomView(v);
  st?.syncRoomView(v);
};
export const syncPlayUiMeta = (pad: Pad, spec: boolean, s6: S6, v: RoomView): void => {
  pad?.vgpRuntime.syncSpectator(spec);
  pad?.sync();
  s6?.syncRoomMeta(v);
};
export const applyPlaySideEffects = (v: RoomView, ensure: (x: RoomView) => void, ice: Sync, tp: Tp): void => {
  ensure(v);
  ice?.syncRoomView(v);
  if (v.sfuPeers) void tp.syncRemotePeers(v.sfuPeers);
};
export const reportDesktopInputType = (h: Hints, pad: boolean, ws: Ws): void => {
  if (h.deviceType === 'desktop') ws.sendInputType((h.inputType = pad ? 'gamepad' : 'keyboard'));
};
export const endPlayMatch = (obs: Obs, chr: Chr, sv: Save, end: () => void): void => {
  obs.onEndMatch();
  chr?.noteLocalEndMatch();
  sv.clearSavedMatch();
  end();
};
export const applyPlayStats = (s: PlayRoomHubStats, setF: (n: number) => void, s6: Stat, s7: Stat, sv: Save): void => {
  setF(s.frame);
  s6?.syncStats(s);
  s7?.syncStats(s);
  sv.onStats(s.frame);
};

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
