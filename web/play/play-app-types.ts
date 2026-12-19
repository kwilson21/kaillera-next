import type { RuntimeConfig } from '../site/runtime-config.ts';
import type { ControlTransferManager } from '../transport/control-transfer-manager.ts';
import type { DeferredSfuTransport } from '../transport/deferred-sfu-transport.ts';
import type { RoomTransportCoordinator } from '../transport/room-transport-coordinator.ts';
import type { StorageLike } from './host-settings.ts';
import type { MatchSaveStore, VerifiedMatchSave } from './match-save-v2.ts';
import type { PlayUiViewModel } from './play-ui.ts';
import type { PlaySessionController } from './session-controller.ts';

export interface MountedPlayApp {
  readonly viewModel: PlayUiViewModel;
  readonly controller: PlaySessionController;
  readonly matchSaveStore: MatchSaveStore;
  readonly transport: DeferredSfuTransport;
  readonly coordinator: RoomTransportCoordinator;
  readonly transfers: ControlTransferManager;
  isAudioMuted(): boolean;
  saveMatchCheckpoint(frame: number, snapshotBytes: Uint8Array): Promise<boolean>;
  showFatalError(message: string): void;
  dispose(): void;
}

export interface MountPlayV2Options {
  readonly fetchImpl?: typeof fetch;
  readonly navigate?: ((url: string) => void) | undefined;
  readonly onGestureAck?: (() => void) | undefined;
  readonly storage?: StorageLike | null | undefined;
  readonly onRestoredSnapshot?: (record: VerifiedMatchSave) => void;
  readonly getHighestContiguousFrame?: (departedSlot: number) => number;
  readonly runtimeConfig?: RuntimeConfig | undefined;
}
