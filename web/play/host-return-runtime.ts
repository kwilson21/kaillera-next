import type { GameMode, RoomView } from '../../shared/protocol/room-schemas.ts';
import type { JoinedReplyInfo, RoomWsClient } from '../transport/room-ws-client.ts';
import type { HostReturnChoice } from './dialogs-binder.ts';
import { setShown, type VisibilityTarget } from './dom-visibility.ts';
import { hostModeToGameMode, type StorageLike } from './host-settings.ts';
import { bindHostSettingsDom, type HostSettingsBinderHandle } from './host-settings-binder.ts';
import type { PlayLaunchParams } from './launch-params.ts';
import { bindPlayerNameDom, type PlayerNameBinderHandle } from './name-binder.ts';
import { PLAY_IDS } from './play-ids.ts';
import { createRoomConnectGuards } from './room-connect-guards.ts';
import { promptRoomPassword, writeRoomPassword } from './room-password.ts';
import type { PlaySessionController } from './session-controller.ts';
import type { ShellBinder } from './shell-binder.ts';
import { getShellWait } from './shell-waits.ts';
import { tokenClaims } from './token-claims.ts';

const PID_KEY = 'kn-player-id';
const tokKey = (r: string): string => `kn-reconnect-token:${r}`;
const hostKey = (r: string): string => `kn-host-return:${r}`;
const pKey = (r: string, pid?: string): string => (pid ? `kn-player-return:${r}:${pid}` : `kn-player-return:${r}`);
interface SavedSeat {
  readonly pid: string;
  readonly token: string;
}
const rw = (local: boolean, key: string, val?: string | null): string | null => {
  try {
    const s = local ? globalThis.localStorage : globalThis.sessionStorage;
    if (val === undefined) return s?.getItem(key) ?? null;
    if (val === null) s?.removeItem(key);
    else s?.setItem(key, val);
  } catch {}
  return null;
};
const clearMatchingLocal = (key: string, pid?: string | null): void => {
  const raw = rw(true, key);
  if (!raw) return;
  const storedPid = tokenClaims(raw)?.pid;
  if (pid && storedPid && storedPid !== pid) return;
  rw(true, key, null);
};
export function clearRoomReturnTokens(roomId: string, pid?: string | null): void {
  clearMatchingLocal(hostKey(roomId), pid);
  clearMatchingLocal(pKey(roomId), pid);
  if (pid) clearMatchingLocal(pKey(roomId, pid), pid);
  rw(false, tokKey(roomId), null);
  writeRoomPassword(roomId, undefined);
}
function readSeat(r: string, tok: string | null, pid?: string | null): SavedSeat | null {
  if (!tok || !r) return null;
  const c = tokenClaims(tok);
  if (c?.k !== 'reconnect' || c.room !== r || !c.pid || c.exp * 1000 <= Date.now()) return null;
  return pid && c.pid !== pid ? null : { pid: c.pid, token: tok };
}
export function stripReturnParamsFromLocation(): void {
  try {
    const [loc, hist] = [globalThis.location, globalThis.history];
    if (!loc || typeof hist?.replaceState !== 'function') return;
    const [p, h] = [new URLSearchParams(loc.search ?? ''), new URLSearchParams((loc.hash ?? '').replace(/^#/, ''))];
    if (!p.has('returnHost') && !h.has('returnPlayer')) return;
    p.delete('returnHost');
    h.delete('returnPlayer');
    const [qs, hs] = [p.toString(), h.toString()];
    hist.replaceState(null, '', `${loc.pathname ?? ''}${qs ? `?${qs}` : ''}${hs ? `#${hs}` : ''}`);
  } catch {}
}
export function resolveInitialIdentityPlan(search: string, launch: PlayLaunchParams, solo: boolean) {
  let savedHost: SavedSeat | null = null;
  const hasPid = new URLSearchParams(search).has('pid');
  if (launch.role === 'spectator') {
    const storedPid = rw(false, PID_KEY);
    const pid =
      hasPid || (launch.pid && launch.pid !== storedPid) ? launch.pid : `p-${Math.random().toString(36).slice(2, 10)}`;
    return { pid, initialToken: null, savedHost, missingReturnError: null, promptHostReturn: false };
  }
  const tabPid = hasPid ? launch.pid : rw(false, PID_KEY) || launch.pid;
  if (!hasPid) rw(false, PID_KEY, tabPid);
  const ret = (s: SavedSeat | null, missingReturnError: string | null, promptHostReturn = false) => ({
    pid: s?.pid ?? tabPid,
    initialToken: s?.token ?? null,
    savedHost,
    missingReturnError,
    promptHostReturn,
  });
  if (solo) return ret(null, null, false);
  savedHost = readSeat(launch.roomId, rw(true, hostKey(launch.roomId)));
  const rp = launch.returnPlayer;
  if (rp) {
    const s = readSeat(launch.roomId, rw(true, pKey(launch.roomId, rp)) ?? rw(true, pKey(launch.roomId)), rp);
    return ret(s, s ? null : 'This browser no longer has a saved seat for this room.');
  }
  if (launch.returnHost)
    return ret(savedHost, savedHost ? null : 'This browser no longer has a saved host seat for this room.');
  const tab = readSeat(launch.roomId, rw(false, tokKey(launch.roomId)), hasPid ? launch.pid : null);
  return ret(tab, null, !tab && savedHost !== null);
}
export function persistJoinedReturnTokens(roomId: string, activePid: string, info: JoinedReplyInfo): void {
  if (!info.reconnectToken) return void (info.role === 'spectator' && rw(false, tokKey(roomId), null));
  rw(false, PID_KEY, activePid);
  rw(false, tokKey(roomId), info.reconnectToken);
  if (info.role !== 'player') return;
  if (info.view.roomOwnerId === activePid) {
    rw(true, hostKey(roomId), info.reconnectToken);
    rw(true, pKey(roomId), null);
    rw(true, pKey(roomId, activePid), null);
  } else {
    rw(true, pKey(roomId), info.reconnectToken);
    rw(true, pKey(roomId, activePid), info.reconnectToken);
  }
}
export function applyIdentityStorage(
  roomId: string,
  pid: string,
  token: string | null,
  ws: RoomWsClient,
  ctrl: PlaySessionController,
  shell: ShellBinder | null,
): void {
  ws.setIdentity(pid, token);
  ctrl.setLocalPid(pid);
  shell?.setLocalPid?.(pid);
  rw(false, PID_KEY, pid);
  rw(false, tokKey(roomId), token);
}
const isVis = (el: Element | null): el is Element & VisibilityTarget =>
  el !== null && typeof el === 'object' && 'hidden' in el;
export function openHostReturnDialog(doc: Document, shellBinder: ShellBinder | null, showHostBtn: boolean): void {
  const dlg = doc.getElementById(PLAY_IDS.hostReturnDialog);
  if (dlg && typeof dlg.querySelector === 'function') {
    const [h, g] = [dlg.querySelector('[value="host"]'), dlg.querySelector('[value="guest"]')];
    if (isVis(h)) setShown(h, showHostBtn);
    if (isVis(g)) setShown(g, true);
  }
  shellBinder?.dispatch({ type: 'OPEN_DIALOG', dialog: PLAY_IDS.hostReturnDialog });
}
export function resolveChoice(
  c: HostReturnChoice,
  host: SavedSeat | null,
  applyId: (pid: string, tok: string | null) => void,
  ws: RoomWsClient,
  onBack: () => void,
): void {
  if (c === 'back') return onBack();
  if (c === 'host' && host) applyId(host.pid, host.token);
  else applyId(`p-${Math.random().toString(36).slice(2, 10)}`, null);
  ws.connect();
}
export const badTok = (c: string): boolean => c === 'INVALID_RECONNECT_TOKEN' || c === 'STALE_RECONNECT_TOKEN';
export function recoverInvalid(
  c: string,
  msg: string,
  doc: Document,
  l: PlayLaunchParams,
  pid: string,
  ws: RoomWsClient,
  sh: ShellBinder | null,
  vm: { setStatusMessage(m: string): void } | null,
  onFatal: (m: string) => void,
): void {
  vm?.setStatusMessage(`Room error (${c}): ${msg}`);
  clearRoomReturnTokens(l.roomId, pid);
  ws.setReconnectToken(null);
  ws.close();
  if (l.returnHost || l.returnPlayer) return onFatal('This browser no longer has an active saved seat for this room.');
  if (sh && sh.getState().screen !== 'lobby') sh.dispatch({ type: 'RETURN_TO_LOBBY' });
  openHostReturnDialog(doc, sh, false);
}
export const bindLivePlayerNameCommit = (
  doc: Document,
  initialName: string,
  ws: Pick<RoomWsClient, 'sendSetName'>,
  canSend: () => boolean = () => true,
): PlayerNameBinderHandle =>
  bindPlayerNameDom({ doc, initialName, onNameCommit: (n) => void (canSend() && ws.sendSetName(n)) });
interface MutablePatch {
  mode?: GameMode;
  listed?: boolean;
  romSharing?: boolean;
}
export const bindSettings = (
  doc: Document,
  storage: StorageLike | null | undefined,
  shellBinder: ShellBinder | null,
  getAutoDelayFrames: () => number,
  getWs: () => RoomWsClient | null,
): HostSettingsBinderHandle =>
  bindHostSettingsDom({
    doc,
    storage,
    shellBinder,
    getAutoDelayFrames,
    onChange: (_s, ch) => {
      const patch: MutablePatch = {};
      if (ch.mode === 'streaming') patch.romSharing = false;
      if (ch.mode !== undefined) patch.mode = hostModeToGameMode(ch.mode);
      if (ch.listed !== undefined) patch.listed = ch.listed;
      if (Object.keys(patch).length > 0) getWs()?.sendUpdateRoomSettings(patch);
    },
    onPasswordChange: (password) => void getWs()?.sendUpdateRoomSettings({ password }),
  });
export function endHostAttemptIfActive(controller: PlaySessionController, checkHostSlot = false): void {
  const v = controller.getLatestView();
  if (!v || v.state !== 'playing' || v.attemptId <= 0) return;
  if (checkHostSlot) {
    const slot = controller.getLocalSlot();
    if (slot === null || (v.matchHostSlot !== slot && v.seats[slot]?.pid !== v.roomOwnerId)) return;
  }
  controller.endAttempt(v.attemptId);
}
export function onBootReturn(shell: ShellBinder | null, controller: PlaySessionController): void {
  shell?.dispatch({ type: getShellWait('core-worker-boot-ready').recoveryEvent });
  shell?.noteBootRejected(controller.getLatestView()?.attemptId ?? null);
  endHostAttemptIfActive(controller, true);
}
export function leaveCleanup(
  roomId: string,
  pid: string,
  shell: ShellBinder | null,
  chrome: { readonly feedback: { prompt(): void } } | null,
  saves: { deleteRoom(id: string): Promise<void> },
): void {
  clearRoomReturnTokens(roomId, pid);
  shell?.dispatch({ type: 'RETURN_TO_LOBBY' });
  chrome?.feedback.prompt();
  void saves.deleteRoom(roomId).catch(() => undefined);
}
export const CLOSED_ROOM_WS_CODES: ReadonlySet<string> = new Set(['ROOM_NOT_FOUND', 'ROOM_CLOSED']);
export const NO_JOIN_LINK_FATAL_CODES: ReadonlySet<string> = new Set([
  'reconnect-deadline',
  'reconnect-exhausted',
  'ws-connect-timeout',
  'ROOM_NOT_FOUND',
  'ROOM_CLOSED',
  'BANNED',
]);
export const shouldHideJoinLinkForFatal = (code?: string): boolean =>
  Boolean(code && NO_JOIN_LINK_FATAL_CODES.has(code));
export const closedRoomJoinUrl = (roomId: string): string => `/join?room=${encodeURIComponent(roomId)}`;
export function probeRoomClosed(fetchImpl: typeof fetch, roomId: string, onClosed: () => void): void {
  void fetchImpl(`/api/v2/rooms/${encodeURIComponent(roomId)}`, { cache: 'no-store' })
    .then(async (res) => {
      if (res.status === 404) return onClosed();
      if (!res.ok) return;
      const body: unknown = await res.json().catch(() => null);
      if (typeof body === 'object' && body !== null && 'state' in body && body.state === 'closed') onClosed();
    })
    .catch(() => {});
}
export function computeHasReadyRom(
  view: RoomView,
  localPid: string,
  emu: { hasRom(): boolean; hasMatchingRom?: ((sha: string) => boolean) | undefined } | null,
): boolean {
  if (!emu) return false;
  return view.roomOwnerId !== localPid && view.romSha256
    ? (emu.hasMatchingRom?.(view.romSha256) ?? emu.hasRom())
    : emu.hasRom();
}
export function createClosedRoomGuard(
  roomId: string,
  soloRequested: boolean,
  fetchImpl: typeof fetch,
  getPid: () => string,
  isLeaving: () => boolean,
  onRedirectStart: () => void,
  cleanup: () => void,
  goHome: (url: string) => void,
  showFatal: (m: string, opts?: { readonly hideJoinLink?: boolean }) => void,
) {
  let redirected = false;
  const redirect = (): void => {
    if (redirected || isLeaving()) return;
    redirected = true;
    onRedirectStart();
    clearRoomReturnTokens(roomId, getPid());
    cleanup();
    goHome(closedRoomJoinUrl(roomId));
  };
  return {
    redirect,
    probe: (): void => void (!soloRequested && !isLeaving() && probeRoomClosed(fetchImpl, roomId, redirect)),
    enterFatal: (m: string, code?: string): void =>
      code && CLOSED_ROOM_WS_CODES.has(code)
        ? redirect()
        : void [cleanup(), showFatal(m, { hideJoinLink: shouldHideJoinLinkForFatal(code) })],
  };
}
export function createPlayConnectionGuards(o: {
  readonly doc: Document;
  readonly launch: PlayLaunchParams;
  readonly soloRequested: boolean;
  readonly fetchImpl: typeof fetch;
  readonly getPid: () => string;
  readonly isLeaving: () => boolean;
  readonly onRedirectStart: () => void;
  readonly cleanup: () => void;
  readonly goHome: (url: string) => void;
  readonly showFatal: (m: string, opts?: { readonly hideJoinLink?: boolean }) => void;
  readonly getShellBinder: () => ShellBinder | null;
  readonly onHostWaitChange: (waiting: boolean) => void;
  readonly setStatus: (message: string) => void;
}) {
  const closedGuard = createClosedRoomGuard(
    o.launch.roomId,
    o.soloRequested,
    o.fetchImpl,
    o.getPid,
    o.isLeaving,
    o.onRedirectStart,
    o.cleanup,
    o.goHome,
    o.showFatal,
  );
  const connectGuards = createRoomConnectGuards({
    get localPid() {
      return o.getPid();
    },
    getShellBinder: o.getShellBinder,
    onHostWaitChange: o.onHostWaitChange,
    setStatus: o.setStatus,
    onFatalError: (m, code) => closedGuard.enterFatal(m, code),
  });
  const onWsError = (
    c: string,
    m: string,
    ws: RoomWsClient,
    vm: { setStatusMessage(m: string): void } | null,
  ): void => {
    if (CLOSED_ROOM_WS_CODES.has(c)) return closedGuard.redirect();
    if (c === 'KICKED' || c === 'BANNED') {
      clearRoomReturnTokens(o.launch.roomId, o.getPid());
      ws.close();
      return closedGuard.enterFatal(m, c);
    }
    if (c === 'INVALID_PASSWORD') {
      writeRoomPassword(o.launch.roomId, undefined);
      return promptRoomPassword(
        o.doc,
        m,
        (pw) => void [writeRoomPassword(o.launch.roomId, pw), ws.retryJoinWithPassword(pw)],
        () => o.goHome('/'),
      );
    }
    if (badTok(c))
      return recoverInvalid(c, m, o.doc, o.launch, o.getPid(), ws, o.getShellBinder(), vm, closedGuard.enterFatal);
    connectGuards.handleWsError(c, m);
  };
  return { connectGuards, closedGuard, onWsError };
}
export function subscribeUiBanners(
  viewModel: { subscribe(fn: (ui: { desyncBannerVisible: boolean; savedMatchPrompt: unknown }) => void): () => void },
  getShell: () => ShellBinder | null,
): () => void {
  return viewModel.subscribe((ui) => {
    const sh = getShell();
    const b = sh?.getState().banners;
    if (b && b.desyncNotice !== ui.desyncBannerVisible)
      sh.dispatch({ type: 'SET_BANNER', key: 'desyncNotice', open: ui.desyncBannerVisible });
    if (b && b.matchSavePrompt !== (ui.savedMatchPrompt !== null))
      sh.dispatch({ type: 'SET_BANNER', key: 'matchSavePrompt', open: ui.savedMatchPrompt !== null });
  });
}
export function guardUnload(getShell: () => ShellBinder | null): () => void {
  const onBeforeUnload = (ev: Event): void => {
    const st = getShell()?.getState();
    if (!st || st.role !== 'host' || (st.screen !== 'playing' && st.screen !== 'loading')) return;
    ev.preventDefault();
    if ('returnValue' in ev) Reflect.set(ev, 'returnValue', '');
  };
  globalThis.addEventListener('beforeunload', onBeforeUnload);
  return () => globalThis.removeEventListener('beforeunload', onBeforeUnload);
}
