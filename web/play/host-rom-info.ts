import type { RoomView } from '../../shared/protocol/room-schemas.ts';
import type { RoomWsClient } from '../transport/room-ws-client.ts';
import { setShown } from './dom-visibility.ts';
import { PLAY_IDS } from './play-ids.ts';
import { resolveKnownRom } from './rom-library.ts';
import { formatRomSize } from './rom-library-view.ts';

export interface HostRomInfoState {
  readonly isHost: boolean;
  readonly isSpectator: boolean;
  readonly romSha256: string | null;
  readonly romName: string | null;
  readonly romSize: number | null;
}
export interface LocalRomSummary {
  readonly sha256: string;
  readonly name: string;
  readonly sizeBytes?: number | undefined;
  readonly bytes?: Uint8Array | undefined;
}
export interface HostRomRuntime {
  noteLocalRom(rom: LocalRomSummary): void;
  onRoomView(view: RoomView): void;
}
type LoadedMeta = { readonly sha256: string; readonly name: string; readonly sizeBytes: number };
type WsPort = () => Pick<RoomWsClient, 'sendRomReady'> | null;
const names = new WeakMap<Document, { readonly sha256: string | null; readonly name: string | null }>();

export const getHostRomGameName = (doc: Document, hash: string | null): string | null =>
  !hash ? null : (resolveKnownRom(hash).gameName ?? (names.get(doc)?.sha256 === hash ? names.get(doc)!.name : null));

/** Renders `#host-rom-info` in the lobby matching v1 (`web/static/play.js:506-527`). */
export function renderHostRomInfo(doc: Document, s: HostRomInfoState): void {
  names.set(doc, { sha256: s.romSha256, name: s.romName });
  const el = doc.getElementById(PLAY_IDS.hostRomInfo);
  if (!el) return;
  if (s.isHost || s.isSpectator) return void ((el.textContent = ''), setShown(el, false));
  const name =
    (s.romSha256 ? resolveKnownRom(s.romSha256).gameName : null) ??
    (s.romName || null) ??
    (s.romSha256 ? `Unknown ROM (${s.romSha256.slice(0, 8)})` : '');
  const size = s.romSize && s.romSize > 0 ? formatRomSize(s.romSize) : '';
  el.className = name ? 'host-rom-info ready' : 'host-rom-info pending';
  el.textContent = name ? `Host ROM: ${name}${size ? ` | ${size}` : ''}` : 'Waiting for host to load a ROM';
  setShown(el, true);
}

/** Reconciles local ROM hash/readiness against `RoomView` (`rom-ready`) and drives `#host-rom-info`. */
export function createHostRomRuntime(doc: Document, getWs: WsPort, getPid: () => string): HostRomRuntime {
  let loadedRom: LoadedMeta | null = null;
  let [latestView, lastHostSha, lastHostSentKey]: [RoomView | null, string | null, string | null] = [null, null, null];
  const msg = (ready: boolean, r = loadedRom) => ({
    ready,
    sha256: r?.sha256 ?? null,
    name: r?.name ?? null,
    size: r?.sizeBytes ?? null,
  });
  const reconcile = (): void => {
    const [view, pid, ws] = [latestView, getPid(), getWs()];
    if (!view || view.state !== 'lobby' || !ws) return;
    const mySeat = view.seats.find((s) => s.pid === pid);
    if (!mySeat) return void (lastHostSha = null);
    if (view.roomOwnerId === pid) {
      if (!loadedRom || (view.romSha256 === loadedRom.sha256 && mySeat.romReady)) return;
      const key = `${view.roomVersion}:${loadedRom.sha256}`;
      if (key !== lastHostSentKey && ws.sendRomReady(msg(true))) lastHostSentKey = key;
      return;
    }
    const desired = Boolean(loadedRom && view.romSha256 && loadedRom.sha256 === view.romSha256);
    if ((desired !== mySeat.romReady || view.romSha256 !== lastHostSha) && ws.sendRomReady(msg(desired)))
      lastHostSha = view.romSha256;
  };
  return {
    noteLocalRom(rom: LocalRomSummary): void {
      loadedRom = { sha256: rom.sha256, name: rom.name, sizeBytes: rom.sizeBytes ?? rom.bytes?.byteLength ?? 0 };
      lastHostSentKey = null;
      reconcile();
    },
    onRoomView(view: RoomView): void {
      latestView = view;
      const pid = getPid();
      const isHost = view.roomOwnerId === pid;
      const isSpectator = !isHost && !view.seats.some((s) => s.pid === pid);
      const { romSha256, romName = null, romSize = null } = view;
      renderHostRomInfo(doc, { isHost, isSpectator, romSha256, romName, romSize });
      reconcile();
    },
  };
}
