import type { N64Input } from '../../shared/protocol/wire-codec.ts';
import type { RoomView } from '../../shared/protocol/room-schemas.ts';
import type { NativePause } from '../../shared/roms/native-pause.ts';
import type { GameplayQualitySummary } from '../netcode/gameplay-quality.ts';
import type { TransportAdapter } from '../netcode/transport-iface.ts';
import type { VgpInputSink } from '../ui/virtual-gamepad/vgp-view.ts';
import type { LiveInputOptions } from './controls.ts';
import type { FrontierWaitHandle } from './core-host.ts';
import type { EngineBootInfo } from './engine-session.ts';
import type { NeuralStorageLike } from './neural-weights.ts';
import type { MatchRecoveryPhase } from './notices-model.ts';
import type { PlayRoomEmulatorHub } from './play-room-hub.ts';
import type { LoadedRomRecord } from './rom-library.ts';
import type { PlaySessionController } from './session-controller.ts';
import type { ShellEvent } from './shell-machine.ts';

export interface LiveEmulatorStats {
  readonly fps: number;
  readonly frame: number;
  readonly rollbacks: number;
  readonly predictions?: number | undefined;
  readonly gameplayQuality?: GameplayQualitySummary | undefined;
}

export interface LiveEmulatorOptions {
  readonly doc: Document;
  /** Persistent container (`#v2-stage`) that owns the game canvas; the canvas itself is replaced on every boot. */
  readonly stage: HTMLElement;
  readonly inputSab: SharedArrayBuffer;
  readonly audioSab: SharedArrayBuffer;
  readonly controller: PlaySessionController;
  readonly transport: TransportAdapter;
  readonly roomId: string;
  readonly soloRequested: boolean;
  readonly hub?: PlayRoomEmulatorHub | undefined;
  readonly onStatus: (message: string) => void;
  readonly onCanvasReplaced?: (canvas: HTMLCanvasElement) => void;
  readonly onShellEvent?: (event: ShellEvent) => void;
  readonly onOwnRomHashed?: (hashed: boolean) => void;
  readonly onPreviewToggle?: (overlayOpen: boolean) => void;
  readonly onBootRejected?: (attemptId: number | null) => void;
  readonly onBootRetry?: (attemptId: number | null) => void;
  readonly onRomLoadTimeout?: () => void;
  readonly onCoreReady?: () => void;
  readonly onStreamingGuest?: (attemptId: number, localSlot: number, hostSlot: number) => void;
  readonly startSealWait?: ((onDeadline: () => void, timeoutMs: number) => FrontierWaitHandle) | undefined;
  readonly storage?: NeuralStorageLike | undefined;
  readonly gamepadManager?: LiveInputOptions['gamepadManager'] | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly onReturnToLobby?: (() => void) | undefined;
  readonly deferStartMatch?: ((resume: () => void) => void) | undefined;
  readonly onRomLoaded?: ((rom: LoadedRomRecord) => void) | undefined;
  readonly onToast?: ((message: string, tone?: 'warn' | 'info') => void) | undefined;
  readonly onResyncCompleted?: ((frame: number, gen: number) => void) | undefined;
  readonly onResyncPhaseChange?: ((phase: MatchRecoveryPhase | null) => void) | undefined;
  readonly onNativePauseChange?: ((pause: NativePause | null) => void) | undefined;
  readonly isPlayerActive?: (() => boolean) | undefined;
  readonly onStats?: ((s: LiveEmulatorStats) => void) | undefined;
  readonly onLocalInput?:
    | ((attemptId: number, slot: number, startFrame: number, frames: readonly N64Input[]) => void)
    | undefined;
  readonly onRemoteInput?: ((attemptId: number, slot: number, frame: number, input: N64Input) => void) | undefined;
  readonly onRecoveredRemoteInput?:
    | ((attemptId: number, slot: number, frame: number, input: N64Input) => void)
    | undefined;
  readonly onConfirmedHash?: ((attemptId: number, frame: number, hash: number) => void) | undefined;
  readonly onStalled?: ((waitingSlots: readonly number[], elapsedMs: number) => void) | undefined;
  readonly onError?: ((code: string, message: string) => void) | undefined;
}

export interface LiveEmulatorHandle {
  applyRoomView(view: RoomView): void;
  setAudioMuted(muted: boolean): void;
  getAudioTrack(): MediaStreamTrack | null;
  getAudioState?(): string;
  unlockAudioOnGesture?(): void;
  pulseButtons?(mask: number): void;
  setResetComboHeld?(held: boolean): void;
  isNativePaused?(): boolean;
  requestManualResync?(): Promise<boolean>;
  hasRom(): boolean;
  getRomSha256?(): string | null;
  hasMatchingRom?(expectedSha256?: string | null): boolean;
  getAutoDelayFrames(): number;
  getTouchSink?(): VgpInputSink;
  reloadBindings(nextKeyMap?: Readonly<Record<string, number>> | null): void;
  setRemapPaused(paused: boolean): void;
  getLastLocalInput(): N64Input;
  installSharedRom(rom: { readonly sha256: string; readonly name: string; readonly bytes: Uint8Array }): Promise<void>;
  queryFrontier(departedSlot: number, attemptId?: number): Promise<number | null>;
  sampleRenderHash?(): Promise<number>;
  captureFrame?(): Promise<{ readonly frame: number; readonly bytes: Uint8Array } | null>;
  exportCheckpointSnapshot(timeoutMs?: number): Promise<{ frame: number; snapshotBytes: Uint8Array | null }>;
  restoreMatchSnapshot(frame: number, snapshotBytes: Uint8Array, expectedRomSha256?: string | null): Promise<boolean>;
  readSessionSave?(timeoutMs?: number): Promise<Uint8Array | null>;
  getBootInfo?(): EngineBootInfo | null;
  dispose(): void;
}
