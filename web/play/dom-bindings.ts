import type { MinimalWebSocket } from '../transport/room-ws-client.ts';
import { idSelector, PLAY_IDS } from './play-ids.ts';
import type { PlayUiDomElements } from './play-ui.ts';

export function wrapBrowserWebSocket(url: string): MinimalWebSocket {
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

export function queryPlayUiDom(doc: Document): PlayUiDomElements | null {
  const roomId = doc.querySelector<HTMLElement>(idSelector(PLAY_IDS.roomDisplay));
  const phase = doc.querySelector<HTMLElement>(idSelector(PLAY_IDS.phase));
  const mode = doc.querySelector<HTMLElement>(idSelector(PLAY_IDS.mode));
  const delayReadout = doc.querySelector<HTMLElement>(idSelector(PLAY_IDS.delayReadout));
  const attemptId = doc.querySelector<HTMLElement>(idSelector(PLAY_IDS.attemptId));
  const spectatorCount = doc.querySelector<HTMLElement>(idSelector(PLAY_IDS.spectatorCount));
  const statusLine = doc.querySelector<HTMLElement>(idSelector(PLAY_IDS.engineStatus));
  const desyncBanner = doc.querySelector<HTMLElement>(idSelector(PLAY_IDS.desyncBanner));
  const desyncDetail = doc.querySelector<HTMLElement>(idSelector(PLAY_IDS.desyncDetail));
  const manualResyncBtn = doc.querySelector<HTMLButtonElement>(idSelector(PLAY_IDS.manualResyncBtn));
  const desyncDismissBtn = doc.querySelector<HTMLButtonElement>(idSelector(PLAY_IDS.desyncDismissBtn));
  const matchSaveBanner = doc.querySelector<HTMLElement>(idSelector(PLAY_IDS.matchSaveBanner));
  const matchSaveDetail = doc.querySelector<HTMLElement>(idSelector(PLAY_IDS.matchSaveDetail));
  const matchSaveResumeBtn = doc.querySelector<HTMLButtonElement>(idSelector(PLAY_IDS.matchSaveResumeBtn));
  const matchSaveDiscardBtn = doc.querySelector<HTMLButtonElement>(idSelector(PLAY_IDS.matchSaveDiscardBtn));
  const audioMuteBtn = doc.querySelector<HTMLButtonElement>(idSelector(PLAY_IDS.audioMuteBtn));
  const audioFlushBtn = doc.querySelector<HTMLButtonElement>(idSelector(PLAY_IDS.audioFlushBtn));
  const leaveBtn = doc.querySelector<HTMLButtonElement>(idSelector(PLAY_IDS.leaveBtn));
  const seatsList = doc.querySelector<HTMLElement>(idSelector(PLAY_IDS.playerList));
  const spectatorList = doc.querySelector<HTMLElement>(idSelector(PLAY_IDS.spectatorList));
  const toolbarRoom = doc.querySelector<HTMLElement>(idSelector(PLAY_IDS.toolbarRoom));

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
      replaceChildren() {
        // Seat slots are rendered inside `.player-slot` nodes by `renderSeats`.
      },
    },
    createSeatItem(label: string) {
      return { textContent: label };
    },
    renderSeats(seats, spectators, room) {
      if (typeof seatsList.querySelector !== 'function') return;
      for (const seat of seats) {
        const slotEl = seatsList.querySelector<HTMLElement>(`.player-slot[data-slot="${seat.slot}"]`);
        if (!slotEl) continue;
        const nameEl = slotEl.querySelector<HTMLElement>('.name');
        if (nameEl) {
          nameEl.textContent = seat.displayName;
          nameEl.classList.toggle('empty', !seat.occupied);
        }
        const romEl = slotEl.querySelector<HTMLElement>('.rom-status');
        if (romEl) {
          romEl.textContent = seat.occupied ? (seat.romReady ? '✓ ROM' : 'needs ROM') : '';
          romEl.classList.toggle('ready', seat.occupied && seat.romReady);
          romEl.classList.toggle('not-ready', seat.occupied && !seat.romReady);
        }
      }
      if (spectatorList) spectatorList.textContent = spectators > 0 ? `Watching: ${spectators}` : '';
      if (toolbarRoom) toolbarRoom.textContent = room ? `Room: ${room}` : '';
    },
  };
}

export function queryLiveEmulatorDom(doc: Document) {
  const byId = (id: string) => doc.getElementById(id);
  const asInput = (id: string) => {
    const e = byId(id);
    return typeof HTMLInputElement !== 'undefined' && e instanceof HTMLInputElement ? e : null;
  };
  const asSelect = (id: string) => {
    const e = byId(id);
    return typeof HTMLSelectElement !== 'undefined' && e instanceof HTMLSelectElement ? e : null;
  };
  const rawStart = byId(PLAY_IDS.startBtn);
  return {
    startMatchBtn: typeof HTMLButtonElement !== 'undefined' && rawStart instanceof HTMLButtonElement ? rawStart : null,
    volSlider: asInput(PLAY_IDS.audioVolume),
    delayAuto: asInput(PLAY_IDS.delayAuto),
    optNeural: asInput(PLAY_IDS.optNeuralPrediction),
    modeSelect: asSelect(PLAY_IDS.modeSelect),
    delaySelect: asSelect(PLAY_IDS.delaySelect),
    perfReadout: byId(PLAY_IDS.perfReadout),
    romOverlay: byId(PLAY_IDS.overlay),
    gameScreen: byId(PLAY_IDS.game),
    toolbar: byId(PLAY_IDS.toolbar),
    hostControls: byId(PLAY_IDS.hostControls),
    roomBtn: byId(PLAY_IDS.roomBtn),
    delayEffective: byId(PLAY_IDS.delayEffective),
    predictorSetting: byId(PLAY_IDS.inputPredictorSetting),
  };
}
