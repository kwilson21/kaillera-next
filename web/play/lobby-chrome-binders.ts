import type { RoomView } from '../../shared/protocol/room-schemas.ts';
import { bindFeedbackChrome, type FeedbackChromeHandle } from '../site/site-chrome.ts';
import { startVersionGuard, type VersionGuardHandle } from '../site/version-guard.ts';
import {
  bindUnsupportedBrowserOverlay,
  probeBrowserCapabilities,
  type BrowserProbeEnv,
  type UnsupportedOverlayHandle,
} from './browser-probe.ts';
import type { ClipboardTarget } from './clipboard.ts';
import type { StorageLike } from './host-settings.ts';
import { navigateToSpectate, tryBuildInviteUrl } from './invite-url.ts';
import type { PlayLaunchParams } from './launch-params.ts';
import { bindPlayerNameDom, type PlayerNameBinderHandle } from './name-binder.ts';
import type { NoticesBinderHandle } from './notices-binder.ts';
import { persistPlayerName, resolveInitialPlayerName } from './player-name.ts';
import { bindRosterDom, type RosterBinderHandle } from './roster-binder.ts';
import type { RosterDeviceType, RosterInputType, RosterPlayerInput, RosterSpectatorInput } from './roster-view.ts';
import type { ShellBinder } from './shell-binder.ts';
import { bindSiteMetaDom, buildPlaySessionContext, type SiteMetaBinderHandle } from './site-meta-binder.ts';

export interface PlaySiteChromeOptions {
  readonly doc: Document;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly localPid: string;
  readonly getLocalPid?: (() => string) | undefined;
  readonly getShellBinder: () => Pick<ShellBinder, 'getState' | 'dispatch'> | null;
  readonly getLatestView: () => RoomView | null;
  readonly notices: Pick<NoticesBinderHandle, 'showToast'>;
}

export interface PlaySiteChromeHandle {
  readonly feedback: FeedbackChromeHandle;
  readonly versionGuard: VersionGuardHandle;
  dispose(): void;
}

/** Mounts Play feedback FAB/toolbar/modal and match-aware version guard. */
export function mountPlaySiteChrome(opts: PlaySiteChromeOptions): PlaySiteChromeHandle {
  const feedback = bindFeedbackChrome({
    doc: opts.doc,
    fetchImpl: opts.fetchImpl,
    getSessionContext: () => buildPlaySessionContext(opts.getLatestView(), opts.getLocalPid?.() ?? opts.localPid),
    onToast: (msg, tone) => opts.notices.showToast(msg, tone, 'feedback'),
    onCloseMoreDropdown: () => opts.getShellBinder()?.dispatch({ type: 'CLOSE_OVERLAY' }),
  });
  const versionGuard = startVersionGuard({
    doc: opts.doc,
    fetchImpl: opts.fetchImpl,
    isMatchActive: () => {
      const screen = opts.getShellBinder()?.getState().screen;
      return screen === 'playing' || screen === 'loading' || screen === 'gesture';
    },
  });
  return {
    feedback,
    versionGuard,
    dispose(): void {
      feedback.dispose();
      versionGuard.dispose();
    },
  };
}

export interface Slice3BindersOptions {
  readonly doc: Document;
  readonly shellBinder?: Pick<ShellBinder, 'dispatch'> | null | undefined;
  readonly initialName?: string | null | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly probeEnv?: BrowserProbeEnv | undefined;
  readonly shareUrl?: string | undefined;
  readonly clipboard?: ClipboardTarget | null | undefined;
  readonly onCopyLink?: ((url: string) => void) | undefined;
  readonly onNameCommit?: ((normalizedName: string) => void) | undefined;
  readonly onClaimSlot?: ((slot: number) => void) | undefined;
  readonly onKick?: ((pid: string) => void) | undefined;
  readonly onBan?: ((pid: string) => void) | undefined;
  readonly onWatchInstead?: (() => void) | undefined;
}

export interface Slice3BindersHandle {
  readonly support: UnsupportedOverlayHandle;
  readonly roster: RosterBinderHandle;
  readonly playerName: PlayerNameBinderHandle;
  readonly siteMeta: SiteMetaBinderHandle;
  dispose(): void;
}

export interface NavigatorDeviceHints {
  readonly userAgent?: string;
  readonly maxTouchPoints?: number;
  readonly userAgentData?: { readonly mobile?: boolean };
}

/** Matches v1 mobile detection (`web/static/play.js:348-351`) including iPadOS Safari desktop-mode UAs. */
export function detectMobileDevice(nav?: NavigatorDeviceHints): boolean {
  const n = nav ?? (typeof navigator !== 'undefined' ? navigator : undefined);
  if (!n) return false;
  if (
    'userAgentData' in n &&
    typeof n.userAgentData === 'object' &&
    n.userAgentData !== null &&
    'mobile' in n.userAgentData &&
    n.userAgentData.mobile === true
  ) {
    return true;
  }
  const ua = typeof n.userAgent === 'string' ? n.userAgent : '';
  const touch = typeof n.maxTouchPoints === 'number' ? n.maxTouchPoints : 0;
  return /Mobi|Android|iPhone|iPad|iPod/i.test(ua) || (touch > 0 && /Macintosh/i.test(ua));
}

export interface LocalRosterHints {
  readonly deviceType: RosterDeviceType;
  inputType: RosterInputType;
}

/** Derives initial local device/input hints matching v1 mobile detection. */
export function createLocalRosterHints(): LocalRosterHints {
  const deviceType: RosterDeviceType = detectMobileDevice() ? 'mobile' : 'desktop';
  return { deviceType, inputType: deviceType === 'mobile' ? 'gamepad' : 'keyboard' };
}

/** Projects an authoritative `RoomView` into `RosterBinderHandle.render(...)`. */
export function syncRoomRoster(
  roster: RosterBinderHandle,
  view: RoomView,
  selfId: string | null,
  canClaim: boolean,
  localHint?: LocalRosterHints,
): void {
  const players: RosterPlayerInput[] = [];
  for (const seat of view.seats) {
    if (seat.pid === null) continue;
    const isSelf = seat.pid === selfId;
    players.push({
      id: seat.pid,
      slot: seat.slot,
      name: seat.name ?? `P${seat.slot + 1}`,
      romReady: seat.romReady,
      connected: seat.connected,
      deviceType: seat.deviceType ?? (isSelf ? localHint?.deviceType : undefined),
      inputType: seat.inputType ?? (isSelf ? localHint?.inputType : undefined),
    });
  }
  const spectators: RosterSpectatorInput[] = [];
  if (view.spectators) {
    for (const spec of view.spectators) {
      spectators.push({ id: spec.pid, name: spec.name ?? 'Spectator' });
    }
  }
  roster.render({
    players,
    spectators,
    spectatorCount: view.spectatorCount,
    ownerId: view.roomOwnerId,
    selfId,
    canClaim,
  });
}

export interface PlaySlice3WsPort {
  updatePendingName(name: string): void;
  sendSetName(name: string): boolean;
  sendClaimSlot(slot: number): boolean;
  sendKick?(targetPid: string): boolean;
  sendBan?(targetPid: string): boolean;
}

export function emitPlayStartupAnnouncements(): void {
  console.log('kaillera-next — v0.9 forever');
  console.log('Welcome to a new EmuLinker Server!');
  console.log('Edit language.properties to setup your login announcements');
}

export function prepSlice3(
  doc: Document,
  origin: string,
  launch: PlayLaunchParams,
  opts: { readonly fetchImpl?: typeof fetch | undefined; readonly storage?: StorageLike | null | undefined },
  getWs: () => PlaySlice3WsPort | null,
) {
  emitPlayStartupAnnouncements();
  const shareUrl = tryBuildInviteUrl({ origin, roomCode: launch.roomId, sfuProvider: launch.sfuProvider }) ?? undefined;
  const onWatchInstead = () => navigateToSpectate({ origin, roomCode: launch.roomId, sfuProvider: launch.sfuProvider });
  const initialName = resolveInitialPlayerName(launch.hasExplicitName ? launch.name : null, opts.storage);
  return {
    initialName,
    options: {
      doc,
      fetchImpl: opts.fetchImpl,
      initialName,
      onNameCommit: (normalized: string): void => {
        persistPlayerName(normalized, opts.storage);
        const ws = getWs();
        ws?.updatePendingName(normalized);
        ws?.sendSetName(normalized);
      },
      onClaimSlot: (slot: number): void => void getWs()?.sendClaimSlot(slot),
      onKick: (pid: string): void => void getWs()?.sendKick?.(pid),
      onBan: (pid: string): void => void getWs()?.sendBan?.(pid),
      shareUrl,
      onWatchInstead,
    } satisfies Slice3BindersOptions,
  };
}

/** Unites all Slice 3 pure view-model DOM binders with zero inline styles and sole `setShown` visibility. */
export function mountSlice3Binders(opts: Slice3BindersOptions): Slice3BindersHandle {
  const { doc, shellBinder } = opts;
  const support = bindUnsupportedBrowserOverlay({
    doc,
    capabilities: probeBrowserCapabilities(opts.probeEnv),
    shareUrl: opts.shareUrl,
    clipboard: opts.clipboard,
    onCopyLink: opts.onCopyLink,
    onWatchInstead: opts.onWatchInstead,
  });
  if (!support.verdict.supported) {
    shellBinder?.dispatch({ type: 'COMPAT_UNSUPPORTED' });
  }
  const roster = bindRosterDom({
    doc,
    onClaimSlot: opts.onClaimSlot,
    onKick: opts.onKick,
    onBan: opts.onBan,
  });
  const playerName = bindPlayerNameDom({
    doc,
    initialName: opts.initialName,
    onNameCommit: opts.onNameCommit,
  });
  const siteMeta = bindSiteMetaDom({ doc, fetchImpl: opts.fetchImpl });

  return {
    support,
    roster,
    playerName,
    siteMeta,
    dispose(): void {
      support.dispose();
      roster.dispose();
      playerName.dispose();
      siteMeta.dispose();
    },
  };
}
