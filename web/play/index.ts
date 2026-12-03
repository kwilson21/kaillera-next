import { createAudioRingSab, SabAudioRing } from '../audio/sab-audio-ring.ts';
import { createInputSab } from '../input/input-sab.ts';
import { CfRealtimeAdapter } from '../transport/cf-realtime-adapter.ts';
import { RoomWsClient, type MinimalWebSocket } from '../transport/room-ws-client.ts';
import type { SfuProviderKind, SfuTransportAdapter } from '../transport/sfu-adapter.ts';
import { IndexedDbMatchSaveBackend, MatchSaveStore } from './match-save-v2.ts';
import { bindPlayUiDom, PlayUiViewModel, type PlayUiDomElements } from './play-ui.ts';
import { PlaySessionController } from './session-controller.ts';

export interface PlayLaunchParams {
  readonly roomId: string;
  readonly pid: string;
  readonly name: string;
  readonly role: 'player' | 'spectator';
  readonly sfuProvider: SfuProviderKind;
  readonly sfuOnlyPreferred: boolean;
  readonly romSha256: string | null;
  readonly coreBuildId: string | null;
}

export function parsePlayLaunchParams(search: string): PlayLaunchParams {
  const params = new URLSearchParams(search);
  const rawRoom = params.get('room') ?? 'DEMO01';
  const rawPid = params.get('pid') ?? `p-${Math.random().toString(36).slice(2, 10)}`;
  const rawName = params.get('name') ?? 'Player';
  const rawRole = params.get('role');
  const rawSfu = params.get('sfu');
  const rawRom = params.get('romSha256');
  const rawCore = params.get('coreBuildId');

  return {
    roomId: rawRoom.slice(0, 16),
    pid: rawPid.slice(0, 64),
    name: rawName.slice(0, 24),
    role: rawRole === 'spectator' ? 'spectator' : 'player',
    sfuProvider: rawSfu === 'livekit' ? 'livekit' : 'cloudflare-realtime',
    sfuOnlyPreferred: params.get('sfuOnly') === '1' || params.get('sfuOnly') === 'true',
    romSha256: rawRom && /^[a-f0-9]{64}$/.test(rawRom) ? rawRom : null,
    coreBuildId: rawCore && /^[a-f0-9]{64}$/.test(rawCore) ? rawCore : null,
  };
}

/**
 * Creates the configured SFU transport adapter.
 * LiveKit (`livekit-client`) is dynamically code-split and imported ONLY when `provider === 'livekit'`.
 */
export async function createSfuTransport(provider: SfuProviderKind, localSlot: number): Promise<SfuTransportAdapter> {
  if (provider === 'livekit') {
    const mod = await import('../transport/livekit-adapter.ts');
    return new mod.LiveKitAdapter({ localSlot });
  }
  return new CfRealtimeAdapter({ localSlot });
}

function wrapBrowserWebSocket(url: string): MinimalWebSocket {
  const ws = new WebSocket(url);
  let openHandler: (() => void) | null = null;
  let messageHandler: ((event: { readonly data: unknown }) => void) | null = null;
  let closeHandler: ((event: { readonly code: number; readonly reason: string }) => void) | null = null;
  let errorHandler: (() => void) | null = null;

  ws.addEventListener('open', () => {
    openHandler?.();
  });
  ws.addEventListener('message', (ev) => {
    messageHandler?.({ data: ev.data });
  });
  ws.addEventListener('close', (ev) => {
    closeHandler?.({ code: ev.code, reason: ev.reason });
  });
  ws.addEventListener('error', () => {
    errorHandler?.();
  });

  return {
    get readyState() {
      return ws.readyState;
    },
    get onopen() {
      return openHandler;
    },
    set onopen(fn) {
      openHandler = fn;
    },
    get onmessage() {
      return messageHandler;
    },
    set onmessage(fn) {
      messageHandler = fn;
    },
    get onclose() {
      return closeHandler;
    },
    set onclose(fn) {
      closeHandler = fn;
    },
    get onerror() {
      return errorHandler;
    },
    set onerror(fn) {
      errorHandler = fn;
    },
    send(data: string) {
      ws.send(data);
    },
    close(code?: number, reason?: string) {
      ws.close(code, reason);
    },
  };
}

function queryDomElements(doc: Document): PlayUiDomElements | null {
  const roomId = doc.querySelector<HTMLElement>('#v2-room-id');
  const phase = doc.querySelector<HTMLElement>('#v2-phase');
  const mode = doc.querySelector<HTMLElement>('#v2-mode');
  const delayReadout = doc.querySelector<HTMLElement>('#v2-delay-readout');
  const attemptId = doc.querySelector<HTMLElement>('#v2-attempt-id');
  const spectatorCount = doc.querySelector<HTMLElement>('#v2-spectator-count');
  const statusLine = doc.querySelector<HTMLElement>('#v2-status-line');
  const desyncBanner = doc.querySelector<HTMLElement>('#v2-desync-banner');
  const desyncDetail = doc.querySelector<HTMLElement>('#v2-desync-detail');
  const manualResyncBtn = doc.querySelector<HTMLButtonElement>('#v2-manual-resync-btn');
  const desyncDismissBtn = doc.querySelector<HTMLButtonElement>('#v2-desync-dismiss-btn');
  const matchSaveBanner = doc.querySelector<HTMLElement>('#v2-match-save-banner');
  const matchSaveDetail = doc.querySelector<HTMLElement>('#v2-match-save-detail');
  const matchSaveResumeBtn = doc.querySelector<HTMLButtonElement>('#v2-match-save-resume-btn');
  const matchSaveDiscardBtn = doc.querySelector<HTMLButtonElement>('#v2-match-save-discard-btn');
  const audioMuteBtn = doc.querySelector<HTMLButtonElement>('#v2-audio-mute-btn');
  const audioFlushBtn = doc.querySelector<HTMLButtonElement>('#v2-audio-flush-btn');
  const leaveBtn = doc.querySelector<HTMLButtonElement>('#v2-leave-btn');
  const seatsList = doc.querySelector<HTMLUListElement>('#v2-seats-list');

  if (
    !roomId ||
    !phase ||
    !mode ||
    !delayReadout ||
    !attemptId ||
    !spectatorCount ||
    !statusLine ||
    !desyncBanner ||
    !desyncDetail ||
    !manualResyncBtn ||
    !desyncDismissBtn ||
    !matchSaveBanner ||
    !matchSaveDetail ||
    !matchSaveResumeBtn ||
    !matchSaveDiscardBtn ||
    !audioMuteBtn ||
    !audioFlushBtn ||
    !leaveBtn ||
    !seatsList
  ) {
    return null;
  }

  return {
    roomId,
    phase,
    mode,
    delayReadout,
    attemptId,
    spectatorCount,
    statusLine,
    desyncBanner,
    desyncDetail,
    manualResyncBtn,
    desyncDismissBtn,
    matchSaveBanner,
    matchSaveDetail,
    matchSaveResumeBtn,
    matchSaveDiscardBtn,
    audioMuteBtn,
    audioFlushBtn,
    leaveBtn,
    seatsList: {
      replaceChildren(...nodes) {
        seatsList.replaceChildren();
        for (const node of nodes) {
          const li = doc.createElement('li');
          li.className = 'v2-seat-item';
          li.textContent = node.textContent ?? '';
          seatsList.appendChild(li);
        }
      },
    },
    createSeatItem(label: string) {
      return { textContent: label };
    },
  };
}

export interface MountedPlayApp {
  readonly viewModel: PlayUiViewModel;
  readonly controller: PlaySessionController;
  readonly matchSaveStore: MatchSaveStore;
  dispose(): void;
}

export async function mountPlayV2Dom(doc: Document = globalThis.document): Promise<MountedPlayApp | null> {
  const elements = queryDomElements(doc);
  if (!elements) return null;

  if (typeof SharedArrayBuffer === 'undefined') {
    elements.statusLine.textContent = 'SharedArrayBuffer requires cross-origin isolation (COOP/COEP).';
    return null;
  }

  const launch = parsePlayLaunchParams(globalThis.location.search);
  const protocol = globalThis.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const wsUrl = `${protocol}//${globalThis.location.host}/api/v2/rooms/${encodeURIComponent(launch.roomId)}/ws`;

  const inputSab = createInputSab();
  const audioSab = createAudioRingSab(4096);
  const audioRing = new SabAudioRing(audioSab);
  const transport = await createSfuTransport(launch.sfuProvider, 0);
  const matchSaveStore = new MatchSaveStore({ backend: new IndexedDbMatchSaveBackend() });

  let viewModel: PlayUiViewModel | null = null;
  const wsClient = new RoomWsClient({
    url: wsUrl,
    pid: launch.pid,
    name: launch.name,
    role: launch.role,
    sfuOnlyPreferred: launch.sfuOnlyPreferred,
    capabilities: ['rollback-v2', 'manual-resync'],
    createWebSocket: wrapBrowserWebSocket,
    scheduleReconnect: (delayMs, fn) => {
      globalThis.setTimeout(fn, delayMs);
    },
    onRoomView: (view) => {
      viewModel?.applyRoomView(view);
    },
    onError: (code, message) => {
      viewModel?.setStatusMessage(`Room error (${code}): ${message}`);
    },
  });

  const controller = new PlaySessionController({
    localPid: launch.pid,
    wsClient,
    transport,
    inputSab,
    audioSab,
  });

  viewModel = new PlayUiViewModel({
    controller,
    onAudioFlush: () => {
      audioRing.flush();
    },
    onDiscardSavedMatch: (meta) => {
      void matchSaveStore.deleteRoom(meta.roomId).catch(() => {
        // Ignore IndexedDB errors during optional cleanup.
      });
    },
    onLeave: () => {
      void matchSaveStore.deleteRoom(launch.roomId).catch(() => {
        // Ignore IndexedDB errors during optional cleanup.
      });
    },
  });

  const unbindDom = bindPlayUiDom(viewModel, elements);
  const onBlur = (): void => {
    controller.handleWindowBlur();
  };
  globalThis.addEventListener('blur', onBlur);

  if (launch.romSha256 && launch.coreBuildId) {
    try {
      const savedMeta = await matchSaveStore.peek({
        roomId: launch.roomId,
        romSha256: launch.romSha256,
        coreBuildId: launch.coreBuildId,
      });
      if (savedMeta) {
        viewModel.setSavedMatchPrompt(savedMeta);
      }
    } catch {
      // IndexedDB may be disabled in private browsing; proceed cleanly.
    }
  }

  wsClient.connect();

  return {
    viewModel,
    controller,
    matchSaveStore,
    dispose() {
      globalThis.removeEventListener('blur', onBlur);
      unbindDom();
      controller.close();
    },
  };
}

if (typeof document !== 'undefined') {
  document.addEventListener('DOMContentLoaded', () => {
    void mountPlayV2Dom(document);
  });
}
