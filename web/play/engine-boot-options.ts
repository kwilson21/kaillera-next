import type { RoomView } from '../../shared/protocol/room-schemas.ts';
import type { N64Input } from '../../shared/protocol/wire-codec.ts';
import type { EngineBootPlan } from './attempt-plan.ts';
import type { CoreBootParams } from './core-host.ts';
import { DEFAULT_HOST_SETTINGS, loadHostSettings, resolveHostSettingsStorage } from './host-settings.ts';
import type { NeuralStorageLike } from './neural-weights.ts';
import { PLAY_IDS } from './play-ids.ts';
import type { LoadedRomRecord } from './rom-library.ts';

/** The subset of `CoreHost` the session drives (lets tests substitute a recording fake). */
export interface EngineHostPort {
  boot(params: CoreBootParams): Promise<void>;
  stop(): Promise<void>;
  postRemoteInput(slot: number, frame: number, input: N64Input): void;
  postStreamingInput?(slot: number, input: N64Input): void;
  postRemoteAck(slot: number, ackFrame: number): void;
  postSealSlot?(departedSlot: number, sealFrame: number): void;
  postDisconnectedSlots?(mask: number): void;
  postGapAsk?(fromSlot: number, targetSlot: number, fromFrame: number, toFrame: number): void;
  setEarlyVideo?(enabled: boolean): void;
  exportCheckpointSnapshot?(timeoutMs?: number): Promise<{ frame: number; snapshotBytes: Uint8Array | null }>;
  installResyncSnapshot?(targetFrame: number, bytes: Uint8Array, ms?: number): Promise<boolean>;
  resume?(): void;
  isRunning?(): boolean;
}

export interface EngineSessionOptions {
  readonly host: EngineHostPort;
  readonly inputSab: SharedArrayBuffer;
  readonly audioSab: SharedArrayBuffer;
  readonly soloRequested: boolean;
  readonly getLocalSlot: () => number | null;
  readonly getResFactor?: ((streamingHost: boolean) => 1 | 2 | 3 | 4) | undefined;
  readonly getEarlyVideo?: ((isHost: boolean) => boolean) | undefined;
  readonly getNeuralConfig?: () => { readonly enabled: boolean; readonly modelB64: string | null };
  /** Resolves the AudioContext sample rate; may reject (video/emulation continue at 48 kHz). */
  readonly ensureAudioStarted: () => Promise<number>;
  readonly onSpectating: (attemptId: number) => void;
  readonly onStreamingGuest?: ((attemptId: number, localSlot: number, hostSlot: number) => void) | undefined;
  /** Human-readable reason; the engine did not start (or could not be stopped). */
  readonly onBootFailed: (message: string) => void;
  /** The room left `playing` and the engine of a netplay attempt was stopped. */
  readonly onTornDown: () => void;
  readonly deferRestoreUntilReady?: boolean | undefined;
  readonly pushHostSnapshot?: ((frame: number, snapshotBytes: Uint8Array) => Promise<boolean>) | undefined;
}

export interface EngineBootInfo {
  readonly rom: LoadedRomRecord;
  readonly attemptId: number;
  readonly mode: CoreBootParams['mode'];
  readonly delayFrames: number;
  readonly activeSlotMask: number;
  readonly streamingHost?: boolean;
}

export interface PendingRestore {
  readonly frame: number;
  readonly snapshotBytes: Uint8Array;
  readonly romSha256: string | null;
}

export interface BuildEngineBootConfigInput {
  readonly opts: EngineSessionOptions;
  readonly plan: EngineBootPlan;
  readonly rom: LoadedRomRecord;
  readonly view: RoomView | null;
  readonly audioSampleRate: number;
}

export interface BuiltEngineBootConfig {
  readonly params: CoreBootParams;
  readonly bootInfo: EngineBootInfo;
}

export function isRoomHostSlot(view: RoomView | null, localSlot: number | null): boolean {
  if (!view || localSlot === null) return false;
  const localPid = view.seats.find((s) => s.slot === localSlot)?.pid ?? null;
  return (localPid !== null && localPid === view.roomOwnerId) || localSlot === view.matchHostSlot;
}

export function bindLiveEarlyVideoSetting(
  doc: Document,
  storage: NeuralStorageLike | undefined,
  listen: (t: EventTarget, type: string, fn: (ev: Event) => void) => void,
  isHost: () => boolean,
  onToggle: (enabled: boolean) => void,
): (hostBoot: boolean) => boolean {
  const resolvedStorage = resolveHostSettingsStorage(storage);
  const raw = doc.getElementById(PLAY_IDS.optEarlyVideo);
  const checkbox = typeof HTMLInputElement !== 'undefined' && raw instanceof HTMLInputElement ? raw : null;
  let override: boolean | null = null;
  if (checkbox) {
    listen(checkbox, 'change', () => {
      override = checkbox.checked;
      if (isHost()) onToggle(checkbox.checked);
    });
  }
  return (hostBoot: boolean) =>
    hostBoot ? (override ?? loadHostSettings(resolvedStorage).earlyVideo) : DEFAULT_HOST_SETTINGS.earlyVideo;
}

export function isSessionHostOrOwner(view: RoomView | null, localSlot: number | null, soloRequested: boolean): boolean {
  if (soloRequested) return true;
  if (!view || view.state !== 'playing' || localSlot === null) return false;
  const localPid = view.seats.find((s) => s.slot === localSlot)?.pid ?? null;
  return localSlot === view.matchHostSlot || (localPid !== null && localPid === view.roomOwnerId);
}

export function buildEngineBootConfig(input: BuildEngineBootConfigInput): BuiltEngineBootConfig {
  const { opts, plan, rom, view, audioSampleRate } = input;
  const romBuffer = new ArrayBuffer(rom.bytes.byteLength);
  new Uint8Array(romBuffer).set(rom.bytes);
  const neural = opts.getNeuralConfig?.();
  const isHost = isSessionHostOrOwner(view, opts.getLocalSlot(), opts.soloRequested);
  const earlyVideo = opts.getEarlyVideo?.(isHost);
  const baseCore: CoreBootParams = {
    inputSab: opts.inputSab,
    audioSab: opts.audioSab,
    audioSampleRate,
    romBuffer,
    romSha256: rom.sha256,
    attemptId: plan.attemptId,
    localSlot: plan.localSlot,
    activeSlotMask: plan.activeSlotMask,
    delayFrames: plan.delayFrames,
    mode: plan.mode,
    resFactor: opts.getResFactor?.(Boolean(plan.streamingHost)) ?? 1,
  };
  const withEarly: CoreBootParams = earlyVideo !== undefined ? { ...baseCore, earlyVideo } : baseCore;
  const baseParams: CoreBootParams = plan.streamingHost ? { ...withEarly, streamingHost: true } : withEarly;
  const params: CoreBootParams = neural
    ? neural.modelB64
      ? { ...baseParams, neuralEnabled: neural.enabled, neuralModelB64: neural.modelB64 }
      : { ...baseParams, neuralEnabled: neural.enabled }
    : baseParams;
  const baseInfo: EngineBootInfo = {
    rom,
    attemptId: plan.attemptId,
    mode: plan.mode,
    delayFrames: plan.delayFrames,
    activeSlotMask: plan.activeSlotMask,
  };
  return {
    params,
    bootInfo: plan.streamingHost ? { ...baseInfo, streamingHost: true } : baseInfo,
  };
}
