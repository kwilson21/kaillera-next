import type { LoadedCore } from './core-bindings.ts';
import type { WasmWorkerOutMessage } from './worker-protocol.ts';

/** Reads ephemeral session save RAM from the booted WASM core and transfers an ArrayBuffer copy back. */
export function handleReadSessionSave(
  core: Pick<LoadedCore, 'readSessionSave'> | null,
  stopRequested: boolean,
  generation: number,
  requestId: number,
  postMessage: (msg: WasmWorkerOutMessage, transfer?: Transferable[]) => void,
): void {
  if (stopRequested || !core || typeof core.readSessionSave !== 'function') {
    postMessage({ kind: 'session-save-read', generation, requestId, saveBytes: null });
    return;
  }
  let bytes: Uint8Array | null = null;
  try {
    bytes = core.readSessionSave();
  } catch {
    bytes = null;
  }
  if (!bytes || bytes.byteLength === 0) {
    postMessage({ kind: 'session-save-read', generation, requestId, saveBytes: null });
    return;
  }
  const ab = bytes.slice().buffer;
  postMessage({ kind: 'session-save-read', generation, requestId, saveBytes: ab }, [ab]);
}
