import type { MinimalWebSocket } from '../transport/room-ws-client.ts';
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
