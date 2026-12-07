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
