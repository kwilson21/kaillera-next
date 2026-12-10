import type { ControlMessage } from '../../shared/protocol/control-schemas.ts';

export type TransportPath = 'sfu' | 'direct-1v1';

export interface TransportAdapter {
  readonly localSlot: number;
  getActivePath(): TransportPath;
  getRttMs(remoteSlot: number): number;
  getMeasuredRttMs?(remoteSlot: number): number | null;
  sendInputs(payload: Uint8Array, targetSlot?: number): void;
  sendControl(message: ControlMessage, targetSlot?: number): void;
  onInputs(handler: (fromSlot: number, payload: Uint8Array) => void): () => void;
  onControl(handler: (fromSlot: number, message: ControlMessage) => void): () => void;
  switchPath(path: TransportPath): void;
  close(): void;
}
