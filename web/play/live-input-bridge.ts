import { INPUT_WIRE_VERSION, REDUNDANCY_K } from '../../shared/constants.ts';
import {
  createInputDecodeContext,
  decodeInputPacket,
  encodeInputPacket,
  NEUTRAL_INPUT,
  peekInputSlot,
  type N64Input,
} from '../../shared/protocol/wire-codec.ts';
import { InputSabReader } from '../input/input-sab.ts';
import type { TransportAdapter } from '../netcode/transport-iface.ts';
import type { VgpInputSink } from '../ui/virtual-gamepad/vgp-view.ts';
import { bindLiveInputControls, type LiveInputOptions } from './controls.ts';
import type { EngineSession } from './engine-session.ts';
import type { NeuralStorageLike } from './neural-weights.ts';

export interface LiveInputBridgeOptions {
  readonly doc: Document;
  readonly inputSab: SharedArrayBuffer;
  readonly transport: TransportAdapter;
  readonly session: EngineSession;
  readonly gamepadManager?: LiveInputOptions['gamepadManager'] | undefined;
  readonly storage?: NeuralStorageLike | undefined;
  readonly getLocalSlot: () => number | null;
  readonly getAttemptId?: (() => number | null) | undefined;
  readonly isResyncPaused: () => boolean;
  readonly getResyncGen: () => number;
  readonly onRemoteInput?: ((attemptId: number, slot: number, frame: number, input: N64Input) => void) | undefined;
}

export interface LiveInputBridgeHandle {
  pulseButtons(mask: number): void;
  setResetComboHeld(held: boolean): void;
  getTouchSink(): VgpInputSink;
  reloadBindings(nextKeyMap?: Readonly<Record<string, number>> | null): void;
  setRemapPaused(paused: boolean): void;
  getLastLocalInput(): N64Input;
  resetDecodeContext(): void;
  dispose(): void;
}

/** Emits `{ ext: true }` on the first `REDUNDANCY_K` newly authored frames of an attempt or resync. */
export class ExtAnchorBurst {
  private remaining = REDUNDANCY_K;
  private lastStartFrame = -1;

  reset(): void {
    this.remaining = REDUNDANCY_K;
    this.lastStartFrame = -1;
  }

  next(startFrame: number): boolean {
    if (this.remaining <= 0) return false;
    if (startFrame > this.lastStartFrame) {
      this.lastStartFrame = startFrame;
      this.remaining -= 1;
    }
    return true;
  }

  sendLocalInput(
    transport: TransportAdapter,
    msg: {
      readonly attemptId: number;
      readonly slot: number;
      readonly startFrame: number;
      readonly ackFrame: number;
      readonly frames: readonly N64Input[];
      readonly targetSlot?: number;
      readonly ext?: boolean | undefined;
      readonly nackMask?: number | undefined;
    },
    resyncGen: number,
  ): void {
    const ext = Boolean(msg.ext || this.next(msg.startFrame));
    const p = encodeInputPacket(
      msg.nackMask
        ? {
            version: INPUT_WIRE_VERSION,
            attemptId: msg.attemptId,
            slot: msg.slot,
            startFrame: msg.startFrame,
            ackFrame: msg.ackFrame,
            frames: msg.frames,
            resyncGen,
            nackMask: msg.nackMask,
          }
        : {
            version: INPUT_WIRE_VERSION,
            attemptId: msg.attemptId,
            slot: msg.slot,
            startFrame: msg.startFrame,
            ackFrame: msg.ackFrame,
            frames: msg.frames,
            resyncGen,
          },
      { ext },
    );
    if (msg.targetSlot !== undefined) transport.sendInputs(p, msg.targetSlot);
    else transport.sendInputs(p);
  }
}

/** Connects local SAB/keyboard/gamepad controls and inbound transport input packets to `EngineSession`. */
export function createLiveInputBridge(opts: LiveInputBridgeOptions): LiveInputBridgeHandle {
  const { doc, inputSab, transport, session, getLocalSlot, getAttemptId, isResyncPaused, getResyncGen, onRemoteInput } =
    opts;
  const hasSab = typeof SharedArrayBuffer !== 'undefined' && inputSab instanceof SharedArrayBuffer;
  const sabReader = hasSab ? new InputSabReader(inputSab) : null;
  const controls = bindLiveInputControls(inputSab, doc, {
    gamepadManager: opts.gamepadManager,
    ownsGamepadLifecycle: false,
    storage: opts.storage,
    getLocalSlot,
  });

  const decodeCtx = createInputDecodeContext();
  const unsubInputs = transport.onInputs((fromSlot, payload) => {
    const claimedSlot = peekInputSlot(payload);
    if (claimedSlot !== null && claimedSlot !== fromSlot) return;
    const expectedAttemptId = getAttemptId?.();
    const expectedResyncGen = getResyncGen();
    const filter =
      expectedAttemptId !== null && expectedAttemptId !== undefined
        ? { expectedAttemptId, expectedResyncGen }
        : { expectedResyncGen };
    const decoded = decodeInputPacket(payload, decodeCtx, filter);
    if (!decoded.ok) return;
    const pkt = decoded.packet;
    if (
      pkt.slot !== fromSlot ||
      isResyncPaused() ||
      (expectedAttemptId !== null && expectedAttemptId !== undefined && pkt.attemptId !== expectedAttemptId) ||
      (pkt.resyncGen ?? 0) !== expectedResyncGen
    ) {
      return;
    }
    if (session.isStreamingHost()) {
      if (pkt.frames[0]) session.routeStreamingInput(pkt.attemptId, pkt.slot, pkt.frames[0]);
      return;
    }
    if (onRemoteInput) {
      for (let i = 0; i < pkt.frames.length; i += 1) {
        const frame = pkt.startFrame - i;
        const input = pkt.frames[i];
        if (frame >= 0 && input) onRemoteInput(pkt.attemptId, pkt.slot, frame, input);
      }
    }
    session.routeRemoteInputBatch(
      pkt.attemptId,
      pkt.slot,
      pkt.startFrame,
      pkt.frames,
      pkt.ackFrame,
      pkt.resyncGen,
      pkt.nackMask,
    );
  });

  return {
    pulseButtons: (mask) => controls.pulseButtons(mask),
    setResetComboHeld: (held) => controls.setResetComboHeld(held),
    getTouchSink: () => ({ ...controls, clearLatches: controls.clearTouchLatches }),
    reloadBindings: (nextKeyMap) => controls.reloadBindings(nextKeyMap),
    setRemapPaused: (paused) => controls.setRemapPaused(paused),
    getLastLocalInput: () => sabReader?.readLatest() ?? NEUTRAL_INPUT,
    resetDecodeContext: () => {
      for (const map of decodeCtx.anchors) map.clear();
    },
    dispose() {
      unsubInputs();
      controls.dispose();
    },
  };
}
