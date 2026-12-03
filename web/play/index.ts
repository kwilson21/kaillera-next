import { z } from 'zod';
import type { RoomView } from '../../shared/protocol/room-schemas.ts';
import { createAudioRingSab, SabAudioRing } from '../audio/sab-audio-ring.ts';
import { createInputSab } from '../input/input-sab.ts';
import { CfRealtimeAdapter } from '../transport/cf-realtime-adapter.ts';
import { DeferredSfuTransport } from '../transport/deferred-sfu-transport.ts';
import { RoomWsClient, type MinimalWebSocket } from '../transport/room-ws-client.ts';
import type { SfuProviderKind, SfuSessionCredentials, SfuTransportAdapter } from '../transport/sfu-adapter.ts';
import { mountLiveEmulator, type LiveEmulatorHandle } from './live-emulator.ts';
import { IndexedDbMatchSaveBackend, MatchSaveStore, type VerifiedMatchSave } from './match-save-v2.ts';
import { bindPlayUiDom, PlayUiViewModel, type PlayUiDomElements } from './play-ui.ts';
import { PlaySessionController } from './session-controller.ts';

export { DeferredSfuTransport } from '../transport/deferred-sfu-transport.ts';

const SfuGrantResponseSchema = z
  .object({
    provider: z.enum(['cloudflare-realtime', 'livekit']),
    roomId: z.string().min(1),
    attemptId: z.number().int().min(0),
    slot: z.number().int().min(0).max(3),
    canPublishMedia: z.boolean(),
    canSendInputs: z.boolean(),
    endpointUrl: z.string().min(1),
    token: z.string().min(1),
  })
  .strict();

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
  readonly transport: DeferredSfuTransport;
  isAudioMuted(): boolean;
  saveMatchCheckpoint(frame: number, snapshotBytes: Uint8Array): Promise<boolean>;
  dispose(): void;
}

export interface MountPlayV2Options {
  readonly fetchImpl?: typeof fetch;
  readonly onRestoredSnapshot?: (record: VerifiedMatchSave) => void;
  readonly getHighestContiguousFrame?: (departedSlot: number) => number;
}

interface SfuCredsRequestPayload {
  readonly roomId: string;
  readonly preferredProvider: SfuProviderKind;
  reconnectToken?: string;
  spectatorPid?: string;
}

export async function fetchSfuCredentials(
  fetchImpl: typeof fetch,
  params: {
    readonly roomId: string;
    readonly reconnectToken?: string;
    readonly spectatorPid?: string;
    readonly provider: SfuProviderKind;
  },
): Promise<SfuSessionCredentials> {
  const payload: SfuCredsRequestPayload = { roomId: params.roomId, preferredProvider: params.provider };
  if (params.reconnectToken !== undefined) payload.reconnectToken = params.reconnectToken;
  else if (params.spectatorPid !== undefined) payload.spectatorPid = params.spectatorPid;

  const res = await fetchImpl('/api/v2/sfu/credentials', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    throw new Error(`SFU credential request failed (HTTP ${res.status})`);
  }
  const grant = SfuGrantResponseSchema.parse(await res.json());
  return {
    provider: grant.provider,
    endpointUrl: grant.endpointUrl,
    sessionId: `${grant.roomId}:${grant.attemptId}`,
    token: grant.token,
    role: grant.canSendInputs ? 'player' : 'watcher',
    expiresAtMs: Date.now() + 3_600_000,
  };
}

export async function mountPlayV2Dom(
  doc: Document = globalThis.document,
  opts: MountPlayV2Options = {},
): Promise<MountedPlayApp | null> {
  const elements = queryDomElements(doc);
  if (!elements) return null;

  if (typeof SharedArrayBuffer === 'undefined') {
    elements.statusLine.textContent = 'SharedArrayBuffer requires cross-origin isolation (COOP/COEP).';
    return null;
  }

  const fetchImpl = opts.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const launch = parsePlayLaunchParams(globalThis.location.search);
  const protocol = globalThis.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const wsUrl = `${protocol}//${globalThis.location.host}/api/v2/rooms/${encodeURIComponent(launch.roomId)}/ws`;

  const inputSab = createInputSab();
  const audioSab = createAudioRingSab(8192);
  const audioRing = new SabAudioRing(audioSab);
  const transport = new DeferredSfuTransport();
  const matchSaveStore = new MatchSaveStore({ backend: new IndexedDbMatchSaveBackend() });

  let audioMuted = false;
  let connectedSlot: number | null = null;
  let lastSnapshot: { frame: number; bytes: Uint8Array } | null = null;
  let viewModel: PlayUiViewModel | null = null;
  let controllerRef: PlaySessionController | null = null;
  let wsClientRef: RoomWsClient | null = null;
  let liveEmulator: LiveEmulatorHandle | null = null;
  const soloRequested = new URLSearchParams(globalThis.location.search).get('solo') === '1';

  const ensureSfuConnected = (view: RoomView): void => {
    const mySeat = view.seats.find((s) => s.pid === launch.pid);
    const assignedSlot = mySeat ? mySeat.slot : launch.role === 'spectator' ? 0 : null;
    if (assignedSlot === null || assignedSlot === connectedSlot) return;

    const reconnectToken = wsClientRef?.getReconnectToken() ?? null;
    if (mySeat && !reconnectToken) {
      // Wait for authenticated RoomDO `joined` reply carrying HMAC reconnectToken.
      return;
    }

    connectedSlot = assignedSlot;
    void (async () => {
      try {
        const rawCreds = await fetchSfuCredentials(
          fetchImpl,
          mySeat && reconnectToken
            ? { roomId: launch.roomId, reconnectToken, provider: launch.sfuProvider }
            : { roomId: launch.roomId, spectatorPid: launch.pid, provider: launch.sfuProvider },
        );
        const creds =
          rawCreds.provider === 'cloudflare-realtime' && reconnectToken
            ? { ...rawCreds, endpointUrl: `${globalThis.location.origin}/api/v2/sfu/cf`, token: reconnectToken }
            : rawCreds;
        const connected = await transport.attachAndConnect(assignedSlot, creds, createSfuTransport);
        if (connected) {
          viewModel?.setStatusMessage(`Connected to ${creds.provider} SFU on P${assignedSlot + 1}.`);
        }
      } catch (err) {
        connectedSlot = null;
        const msg = err instanceof Error ? err.message : 'SFU connect failed';
        viewModel?.setStatusMessage(`SFU error: ${msg}`);
      }
    })();
  };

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
      liveEmulator?.applyRoomView(view);
      ensureSfuConnected(view);
    },
    onSealRequest: (req) => {
      const frontier = Math.max(0, opts.getHighestContiguousFrame?.(req.departedSlot) ?? lastSnapshot?.frame ?? 0);
      controllerRef?.reportDepartedSlotSeal(req.attemptId, req.departedSlot, frontier);
    },
    onError: (code, message) => {
      viewModel?.setStatusMessage(`Room error (${code}): ${message}`);
    },
  });
  wsClientRef = wsClient;

  const controller = new PlaySessionController({
    localPid: launch.pid,
    wsClient,
    transport,
    inputSab,
    audioSab,
  });
  controllerRef = controller;

  const saveMatchCheckpoint = async (frame: number, snapshotBytes: Uint8Array): Promise<boolean> => {
    lastSnapshot = { frame, bytes: snapshotBytes };
    const latestView = controller.getLatestView();
    const romSha = latestView?.romSha256 ?? launch.romSha256;
    const coreId = launch.coreBuildId;
    if (!romSha || !coreId) return false;
    await matchSaveStore.save({
      roomId: launch.roomId,
      matchId: `${launch.roomId}-${latestView?.attemptId ?? 0}`,
      attemptId: latestView?.attemptId ?? 0,
      mode: latestView?.mode ?? 'rollback',
      delay: latestView?.delay ?? 2,
      frame,
      romSha256: romSha,
      coreBuildId: coreId,
      sessionSaveHash: latestView?.sessionSaveHash ?? null,
      snapshotBytes,
    });
    return true;
  };

  viewModel = new PlayUiViewModel({
    controller,
    onAudioMuteChange: (muted) => {
      audioMuted = muted;
      liveEmulator?.setAudioMuted(muted);
      if (muted) {
        audioRing.flush();
      }
    },
    onAudioFlush: () => {
      audioRing.flush();
    },
    onResumeSavedMatch: (meta) => {
      void matchSaveStore
        .load({
          roomId: meta.roomId,
          romSha256: meta.romSha256,
          coreBuildId: meta.coreBuildId,
        })
        .then((record) => {
          if (!record) {
            viewModel?.setStatusMessage('Saved match expired before restore.');
            return;
          }
          audioRing.flush();
          lastSnapshot = { frame: record.meta.frame, bytes: record.snapshotBytes };
          opts.onRestoredSnapshot?.(record);
          viewModel?.setStatusMessage(`Restored saved match snapshot at frame ${record.meta.frame}.`);
        })
        .catch(() => {
          viewModel?.setStatusMessage('Unable to load saved match snapshot.');
        });
    },
    onDiscardSavedMatch: (meta) => {
      void matchSaveStore.deleteRoom(meta.roomId).catch(() => {
        // Ignore IndexedDB errors during optional cleanup.
      });
    },
    onLeave: () => {
      liveEmulator?.dispose();
      liveEmulator = null;
      void matchSaveStore.deleteRoom(launch.roomId).catch(() => {
        // Ignore IndexedDB errors during optional cleanup.
      });
    },
  });

  const unbindDom = bindPlayUiDom(viewModel, elements);
  const onBlur = (): void => {
    controller.handleWindowBlur();
  };
  const onPageHide = (): void => {
    if (lastSnapshot) {
      void saveMatchCheckpoint(lastSnapshot.frame, lastSnapshot.bytes).catch(() => {
        // Best-effort 2-minute return snapshot on pagehide.
      });
    }
  };
  globalThis.addEventListener('blur', onBlur);
  globalThis.addEventListener('pagehide', onPageHide);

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

  const playCanvas = doc.getElementById('v2-play-canvas');
  if (typeof HTMLCanvasElement !== 'undefined' && playCanvas instanceof HTMLCanvasElement) {
    liveEmulator = mountLiveEmulator({
      doc,
      canvas: playCanvas,
      inputSab,
      audioSab,
      controller,
      transport,
      roomId: launch.roomId,
      soloRequested,
      onStatus: (msg) => {
        viewModel?.setStatusMessage(msg);
      },
    });
  }

  if (soloRequested) {
    viewModel.setStatusMessage('Solo mode ready — drop a .z64 ROM or pick a saved ROM to start.');
  } else {
    wsClient.connect();
  }

  return {
    viewModel,
    controller,
    matchSaveStore,
    transport,
    isAudioMuted: () => audioMuted,
    saveMatchCheckpoint,
    dispose() {
      globalThis.removeEventListener('blur', onBlur);
      globalThis.removeEventListener('pagehide', onPageHide);
      liveEmulator?.dispose();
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
